// Chat commands (`piAtelier.*`). Most map to an intent on the target chat or to a UI action in its webview.

import { NS } from "@shared/identity";
import type { PermissionMode } from "@shared/protocol/common";
import type { Intent, ReplyErrorCode } from "@shared/protocol/intents";
import * as vscode from "vscode";
import type { HostActions, IntentResult, Logger } from "../ports";
import type { ChatHub, ChatSurface } from "./chatHub";
import { nextInCycle } from "./helpers";

export const COMMANDS = {
  openInSidebar: `${NS}.openInSidebar`,
  openInEditor: `${NS}.openInEditor`,
  newSession: `${NS}.newSession`,
  /** View title button of the sidebar chat: always acts on the sidebar, not on the active tab. */
  chatViewNewSession: `${NS}.chatView.newSession`,
  focusInput: `${NS}.focusInput`,
  openInTerminal: `${NS}.openInTerminal`,
  abort: `${NS}.abort`,
  cycleMode: `${NS}.cycleMode`,
  setMode: `${NS}.setMode`,
  selectModel: `${NS}.selectModel`,
  cycleThinkingLevel: `${NS}.cycleThinkingLevel`,
  compact: `${NS}.compact`,
  cycleDensity: `${NS}.cycleDensity`,
  approvalFocus: `${NS}.approval.focus`,
  addSelectionToChat: `${NS}.addSelectionToChat`,
  addFileToChat: `${NS}.addFileToChat`,
  openSettings: `${NS}.openSettings`,
  showLogs: `${NS}.showLogs`,
  restartPi: `${NS}.restartPi`,
} as const;

export interface ChatCommandDeps {
  hub: ChatHub;
  actions: HostActions;
  logger: Logger;
}

function errorText(code: ReplyErrorCode): string {
  switch (code) {
    case "invalid":
      return vscode.l10n.t("The request was not valid.");
    case "notReady":
      return vscode.l10n.t("Pi is not ready yet.");
    case "busy":
      return vscode.l10n.t("This is not possible while the agent is working.");
    case "notFound":
      return vscode.l10n.t("That item no longer exists.");
    case "expired":
      return vscode.l10n.t("That request was already answered.");
    case "refused":
      return vscode.l10n.t("This is not allowed here.");
    case "failed":
      return vscode.l10n.t("The action failed. See the log for details.");
  }
}

function modeLabel(mode: PermissionMode): { label: string; detail: string } {
  switch (mode) {
    case "ask":
      return {
        label: vscode.l10n.t({ message: "Ask", comment: ["Name of an approval mode"] }),
        detail: vscode.l10n.t("Confirm edits (with a diff), shell commands and other tools that change things"),
      };
    case "acceptEdits":
      return {
        label: vscode.l10n.t({ message: "Auto-edit", comment: ["Name of an approval mode"] }),
        detail: vscode.l10n.t("Edits inside the workspace run without asking"),
      };
    case "auto":
      return {
        label: vscode.l10n.t({ message: "Auto (Pi native)", comment: ["Name of an approval mode"] }),
        detail: vscode.l10n.t("Nothing asks"),
      };
    case "plan":
      return {
        label: vscode.l10n.t({ message: "Plan", comment: ["Name of an approval mode"] }),
        detail: vscode.l10n.t("Read-only: explore and propose a plan"),
      };
  }
}

export function registerChatCommands(deps: ChatCommandDeps): vscode.Disposable[] {
  const { hub, actions, logger } = deps;

  const noChat = () => {
    void vscode.window.showInformationMessage(vscode.l10n.t("Open a Pi Atelier chat first."));
  };

  /** Runs an intent on a chat (the target chat by default) and reports a failure. */
  const run = async (
    intent: Intent,
    surface: ChatSurface | undefined = hub.target(),
  ): Promise<IntentResult | undefined> => {
    const session = surface?.link.session;
    if (!session) {
      noChat();
      return undefined;
    }
    let result: IntentResult;
    try {
      result = await session.handleIntent(intent);
    } catch (err) {
      result = { ok: false, error: { code: "failed", message: err instanceof Error ? err.message : String(err) } };
    }
    if (!result.ok) {
      logger.warn(`command ${intent.kind} failed: ${result.error.code}: ${result.error.message}`);
      void vscode.window.showWarningMessage(errorText(result.error.code));
    }
    return result;
  };

  const comingSoon = (title: string) => {
    void vscode.window.showInformationMessage(vscode.l10n.t("{0} is coming in a later version of Pi Atelier.", title));
  };

  const register = (id: string, handler: (...args: never[]) => unknown) =>
    vscode.commands.registerCommand(id, async (...args: never[]) => {
      try {
        await handler(...args);
      } catch (err) {
        logger.error(`command ${id} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        void vscode.window.showErrorMessage(errorText("failed"));
      }
    });

  return [
    register(COMMANDS.openInSidebar, () => hub.revealSidebar()),
    register(COMMANDS.openInEditor, () => hub.openPanel()),
    register(COMMANDS.newSession, () => hub.newSession()),
    register(COMMANDS.chatViewNewSession, async () => {
      const sidebar = hub.sidebarSurface() ?? (await hub.revealSidebar());
      if (sidebar) await hub.newSession(sidebar);
    }),

    // alt+p toggles: the keybinding passes { toggle: true } when a chat already has focus.
    register(COMMANDS.focusInput, async (options?: { toggle?: boolean }) => {
      if (options?.toggle) {
        hub.target()?.link.ui({ t: "blurInput" });
        await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
        return;
      }
      (await hub.ensureChat())?.link.ui({ t: "focusInput" });
    }),

    register(COMMANDS.openInTerminal, () => run({ kind: "open.terminal" })),
    register(COMMANDS.abort, async () => {
      if (hub.target()?.link.session) await run({ kind: "abort" });
    }),
    register(COMMANDS.compact, () => run({ kind: "compact" })),
    register(COMMANDS.restartPi, () => run({ kind: "process.restart" })),

    register(COMMANDS.cycleMode, async () => {
      const session = hub.target()?.link.session;
      if (!session) return noChat();
      const snapshot = session.snapshot();
      const next = nextInCycle(snapshot.modes, snapshot.mode);
      if (next && next !== snapshot.mode) await run({ kind: "mode.set", mode: next });
    }),

    register(COMMANDS.setMode, async () => {
      const surface = hub.target();
      const session = surface?.link.session;
      if (!session) return noChat();
      const snapshot = session.snapshot();
      const picked = await vscode.window.showQuickPick(
        snapshot.modes.map((mode) => ({
          ...modeLabel(mode),
          mode,
          description: mode === snapshot.mode ? vscode.l10n.t("current") : undefined,
        })),
        { title: vscode.l10n.t("Approval mode"), placeHolder: vscode.l10n.t("How should tool calls be approved?") },
      );
      if (picked && picked.mode !== snapshot.mode) await run({ kind: "mode.set", mode: picked.mode }, surface);
    }),

    register(COMMANDS.selectModel, async () => {
      (await hub.ensureChat())?.link.ui({ t: "openPicker", picker: "model" });
    }),

    register(COMMANDS.cycleThinkingLevel, async () => {
      const session = hub.target()?.link.session;
      if (!session) return noChat();
      const model = session.snapshot().model;
      if (!model?.reasoning || model.thinkingLevels.length < 2) {
        vscode.window.setStatusBarMessage(vscode.l10n.t("The current model has no thinking levels."), 3_000);
        return;
      }
      const next = nextInCycle(model.thinkingLevels, model.thinking);
      if (next) await run({ kind: "thinking.set", level: next });
    }),

    register(COMMANDS.cycleDensity, () => hub.target()?.link.ui({ t: "cycleDensity" })),

    register(COMMANDS.approvalFocus, () => {
      const target = hub.target();
      const hasApprovals = (surface: ChatSurface) => (surface.link.session?.snapshot().approvals.length ?? 0) > 0;
      const surface = target && hasApprovals(target) ? target : hub.surfaces().find(hasApprovals);
      if (!surface) return;
      surface.reveal(false);
      surface.link.ui({ t: "focusApproval" });
    }),

    // Later wave (src/host/ide): attaching the editor selection needs the editor-context port.
    register(COMMANDS.addSelectionToChat, () => comingSoon(vscode.l10n.t("Add Selection to Chat"))),

    register(COMMANDS.addFileToChat, async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
      const fallback = vscode.window.activeTextEditor?.document.uri;
      const targets = (uris?.length ? uris : uri ? [uri] : fallback ? [fallback] : []).filter(
        (item) => item instanceof vscode.Uri && (item.scheme === "file" || item.scheme === "vscode-remote"),
      );
      if (targets.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t("Select a file to add to the chat."));
        return;
      }
      const surface = await hub.ensureChat();
      if (!surface?.link.session) return;
      for (const target of targets) {
        const stat = await vscode.workspace.fs.stat(target);
        const source = stat.type & vscode.FileType.Directory ? "folder" : "file";
        const result = await run({ kind: "attach.add", source, path: target.fsPath }, surface);
        if (!result?.ok) break;
      }
      surface.link.ui({ t: "focusInput" });
    }),

    register(COMMANDS.openSettings, () => actions.openSettings()),
    register(COMMANDS.showLogs, () => actions.showLogs()),
  ];
}
