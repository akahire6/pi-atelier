// HostActions: the things only the VS Code layer can do for a chat session (ports.ts).
// Thin adapter; the link policy and the terminal command line are tested in ./webview/helpers.

import { NS } from "@shared/identity";
import { safeNoticeText } from "@shared/noticeText";
import type { SettingsTab } from "@shared/protocol/intents";
import * as vscode from "vscode";
import { createDialogEditor } from "./diff/dialogEditor";
import { createDiffEditor, diffEditorSupported } from "./diff/editor";
import { showErrorMessage, showInformationMessage, showWarningMessage } from "./notifications";
import type {
  DiffRequest,
  HostActions,
  HostNotice,
  Logger,
  PiSettings,
  RewindConflictChoice,
  RewindOtherChats,
  RewindScopeChoice,
} from "./ports";
import {
  buildPiTerminalCommand,
  isAllowedExternalLink,
  isLocalNetworkLink,
  shellKindOf,
  terminalProgram,
} from "./webview/helpers";

/** Pi's installation instructions (the `openInstallGuide` onboarding action). */
export const PI_INSTALL_URL = "https://pi.dev";

/** An identical notice shown again within this time is dropped (several chats reporting the same thing). */
const NOTICE_REPEAT_MS = 3_000;

export interface HostActionsDeps {
  /** `context.extension.id`, for the settings filter. */
  extensionId: string;
  logger: Logger;
  showLogs(): void;
  piSettings(): PiSettings;
  /** The resolved Pi executable, or undefined when it cannot be found. */
  locatePi(): Promise<string | undefined>;
  /** Shows the chat with this key (the "Show" button of a notification). */
  revealChat(chatKey: string): void;
  /** Writes `piAtelier.pi.path`. */
  setPiPath(executable: string): Promise<void>;
  /** `piAtelier.pi.path` was changed from here: forget the cached binary and look again. */
  onPiPathChanged(): void;
  /**
   * Opens the settings webview (src/host/webview/settingsPanel.ts) on a tab. Without it, `openSettings` falls back
   * to VS Code's settings editor filtered to this extension.
   */
  openSettingsPanel?(tab?: SettingsTab): void;
  /** Scans for local model servers with the results in the settings view's Models tab; resolves with those found. */
  detectModelServers?(): Promise<number>;
  /** How a Pi session is called (its name, else its first message), for the rewind question; undefined: unknown. */
  sessionLabel?(sessionId: string): Promise<string | undefined>;
  now?(): number;
}

/** At most `max` lines of a list, then "…". */
function listLines(items: readonly string[], max: number): string {
  return items.slice(0, max).join("\n") + (items.length > max ? "\n…" : "");
}

/** Localized text and severity of a notice, safe to show: no link syntax, invisible characters as labels (B-2). */
export function noticeMessage(notice: HostNotice): { level: "info" | "warning" | "error"; message: string } {
  const { level, message } = noticeText(notice);
  return { level, message: safeNoticeText(message) };
}

function noticeText(notice: HostNotice): { level: "info" | "warning" | "error"; message: string } {
  switch (notice.kind) {
    case "approvalWaiting":
      return { level: "info", message: vscode.l10n.t("Pi is waiting for your approval: {0}", notice.tool) };
    case "dialogWaiting":
      return { level: "info", message: vscode.l10n.t("A Pi extension is waiting for your answer: {0}", notice.title) };
    case "processCrashed":
      return { level: "error", message: vscode.l10n.t("Pi stopped unexpectedly: {0}", notice.detail) };
    case "trustGranted":
      return {
        level: "info",
        message: vscode.l10n.t(
          "The workspace is now trusted. Project resources (.pi settings, extensions, MCP servers) load the next time Pi starts; restart Pi in an open chat to use them now.",
        ),
      };
  }
}

export interface HostActionsHandle {
  actions: HostActions;
  dispose(): void;
}

export function createHostActions(deps: HostActionsDeps): HostActionsHandle {
  const recentNotices = new Map<string, number>();
  const now = () => deps.now?.() ?? Date.now();
  // The native diff (`pia-diff`, with Accept / Reject) and the editor for extension dialogs (src/host/diff).
  // Absent under the unit-test stub of `vscode`.
  const diffEditor = diffEditorSupported() ? createDiffEditor({ logger: deps.logger }) : undefined;
  const dialogEditor = diffEditorSupported() ? createDialogEditor({ logger: deps.logger }) : undefined;

  const actions: HostActions = {
    async openFile(filePath, range) {
      const uri = vscode.Uri.file(filePath);
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type & vscode.FileType.Directory) {
        await vscode.commands.executeCommand("revealInExplorer", uri);
        return;
      }
      const options: vscode.TextDocumentShowOptions = { preview: true };
      if (range?.line !== undefined) {
        const start = Math.max(0, range.line - 1);
        const end = Math.max(start, (range.endLine ?? range.line) - 1);
        options.selection =
          range.endLine !== undefined && end > start
            ? new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER)
            : new vscode.Range(start, 0, start, 0);
      }
      await vscode.commands.executeCommand("vscode.open", uri, options);
    },

    async openLink(url, options) {
      if (!isAllowedExternalLink(url)) {
        if (!options?.quiet) {
          deps.logger.info(`refused to open a link: only http, https and mailto are allowed (${url.slice(0, 200)})`);
        }
        return false;
      }
      // A link to this computer or the local network reaches a local service: ask first (audit 2026-12-08, I-6).
      if (isLocalNetworkLink(url)) {
        const open = vscode.l10n.t("Open Link");
        const choice = await showWarningMessage(
          vscode.l10n.t("Open a link to this computer or your local network?"),
          {
            modal: true,
            detail: `${url.slice(0, 500)}\n\n${vscode.l10n.t(
              "Opening it sends a request to whatever service runs at that address.",
            )}`,
          },
          open,
        );
        if (choice !== open) return false;
      }
      return vscode.env.openExternal(vscode.Uri.parse(url, true));
    },

    async copyToClipboard(text) {
      await vscode.env.clipboard.writeText(text);
    },

    async openDiff(request: DiffRequest) {
      if (!diffEditor) throw new Error("the diff editor is not available");
      await diffEditor.openDiff(request);
    },

    editedProposal(key: string) {
      return diffEditor?.editedProposal(key);
    },

    closeDiff(key: string) {
      diffEditor?.closeDiff(key);
    },

    refreshDiff(request: DiffRequest) {
      return diffEditor?.refreshDiff(request) ?? false;
    },

    async confirmRewindConflicts(files: string[]): Promise<RewindConflictChoice> {
      const shown = files.slice(0, 10).join("\n") + (files.length > 10 ? "\n…" : "");
      const overwrite = vscode.l10n.t("Overwrite");
      const keep = vscode.l10n.t("Keep Their Changes");
      const choice = await showWarningMessage(
        files.length === 1
          ? vscode.l10n.t("1 file changed outside the agent after this checkpoint.")
          : vscode.l10n.t("{0} files changed outside the agent after this checkpoint.", files.length),
        {
          modal: true,
          detail: `${vscode.l10n.t("Overwrite them with the checkpoint, or keep their current content?")}\n\n${shown}`,
        },
        overwrite,
        keep,
      );
      return choice === overwrite ? "overwrite" : choice === keep ? "skip" : "cancel";
    },

    async confirmRewindOtherChats(request: RewindOtherChats): Promise<RewindScopeChoice> {
      const chats = await Promise.all(
        request.sessionIds.map(async (id) => {
          const label = await deps.sessionLabel?.(id).catch(() => undefined);
          return label ?? vscode.l10n.t("Unnamed chat ({0})", id.slice(0, 8));
        }),
      );
      const all = vscode.l10n.t("Restore All");
      const mine = vscode.l10n.t("Only This Chat's Changes");
      const detail = [
        `${vscode.l10n.t("Other chats:")}\n${listLines(chats, 5)}`,
        `${vscode.l10n.t("Files they changed:")}\n${listLines(request.files, 10)}`,
        vscode.l10n.t(
          "“Only This Chat's Changes” keeps what the other chats did, except in files this chat changed as well.",
        ),
      ].join("\n\n");
      const choice = await showWarningMessage(
        chats.length === 1
          ? vscode.l10n.t(
              "Rewinding the code to this message also undoes what another chat changed in this folder after it.",
            )
          : vscode.l10n.t(
              "Rewinding the code to this message also undoes what {0} other chats changed in this folder after it.",
              chats.length,
            ),
        { modal: true, detail },
        all,
        mine,
      );
      return choice === all ? "all" : choice === mine ? "thisChat" : "cancel";
    },

    reportRewindUnsafe(files: string[]) {
      const shown = files.slice(0, 5).join(", ") + (files.length > 5 ? ", …" : "");
      void showWarningMessage(
        files.length === 1
          ? vscode.l10n.t(
              "1 file cannot be restored safely and was left alone: {0}. It is binary or larger than 5 MB, so its current content could not be saved first.",
              shown,
            )
          : vscode.l10n.t(
              "{0} files cannot be restored safely and were left alone: {1}. They are binary or larger than 5 MB, so their current content could not be saved first.",
              files.length,
              shown,
            ),
      );
    },

    async editDialogText(request) {
      return dialogEditor ? dialogEditor.edit(request) : undefined;
    },

    async confirmIncognitoRestart() {
      const restart = vscode.l10n.t("Restart and Lose the Conversation");
      const choice = await showWarningMessage(
        vscode.l10n.t("Restart Pi in this incognito chat?"),
        {
          modal: true,
          detail: vscode.l10n.t(
            "An incognito conversation lives only in Pi's memory. A new Pi process starts with an empty conversation, and the messages so far cannot be brought back.",
          ),
        },
        restart,
      );
      return choice === restart;
    },

    async openSettings(tab?: SettingsTab) {
      if (deps.openSettingsPanel) {
        deps.openSettingsPanel(tab);
        return;
      }
      const query = tab === "permissions" ? `@ext:${deps.extensionId} approval` : `@ext:${deps.extensionId}`;
      await vscode.commands.executeCommand("workbench.action.openSettings", query);
    },

    showLogs() {
      deps.showLogs();
    },

    async openInTerminal(cwd, sessionFile) {
      const located = await deps.locatePi().catch(() => undefined);
      const shell = shellKindOf(vscode.env.shell, process.platform);
      const env = deps.piSettings().env;
      const terminal = vscode.window.createTerminal({
        name: "Pi",
        cwd,
        iconPath: new vscode.ThemeIcon("terminal"),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      });
      terminal.show();
      terminal.sendText(buildPiTerminalCommand(terminalProgram(located), sessionFile, shell), true);
    },

    notifyNotice(notice, chatKey) {
      const { level, message } = noticeMessage(notice);
      const at = now();
      for (const [text, shownAt] of recentNotices) if (at - shownAt >= NOTICE_REPEAT_MS) recentNotices.delete(text);
      if (recentNotices.has(message)) return;
      recentNotices.set(message, at);
      const show =
        level === "error" ? showErrorMessage : level === "warning" ? showWarningMessage : showInformationMessage;
      const reveal = vscode.l10n.t("Show");
      void Promise.resolve(show(message, reveal)).then(
        (choice) => {
          if (choice === reveal) deps.revealChat(chatKey);
        },
        (err: unknown) => deps.logger.warn(`showing a notification failed: ${String(err)}`),
      );
    },

    async pickPiPath() {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        title: vscode.l10n.t("Select the pi executable"),
        openLabel: vscode.l10n.t("Use This File"),
      });
      const file = picked?.[0];
      if (!file) return false;
      await deps.setPiPath(file.fsPath);
      deps.logger.info(`piAtelier.pi.path set to ${file.fsPath}`);
      deps.onPiPathChanged();
      return true;
    },

    async openInstallGuide() {
      await vscode.env.openExternal(vscode.Uri.parse(PI_INSTALL_URL, true));
    },

    async manageTrust() {
      await vscode.commands.executeCommand("workbench.trust.manage");
    },

    async focusSessionTree() {
      // The `<view id>.focus` command VS Code provides for every view (src/host/views: `piAtelier.tree`).
      await vscode.commands.executeCommand(`${NS}.tree.focus`);
    },
  };
  const detect = deps.detectModelServers;
  if (detect) actions.detectModelServers = () => detect();

  return {
    actions,
    dispose: () => {
      diffEditor?.dispose();
      dialogEditor?.dispose();
    },
  };
}
