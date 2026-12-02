// HostActions: the things only the VS Code layer can do for a chat session (ports.ts).
// Thin adapter; the link policy and the terminal command line are tested in ./webview/helpers.

import path from "node:path";
import { DIFF_SCHEME } from "@shared/identity";
import type { SettingsTab } from "@shared/protocol/intents";
import * as vscode from "vscode";
import type { DiffRequest, HostActions, Logger, PiSettings } from "./ports";
import { buildPiTerminalCommand, isAllowedExternalLink, shellKindOf, terminalProgram } from "./webview/helpers";

/**
 * Scheme of the interim read-only diff documents. The diff lane owns `pia-diff` (with accept / reject in the
 * editor title); this one never shows those actions. Replaced in a later wave.
 */
export const READONLY_DIFF_SCHEME = `${DIFF_SCHEME}-ro`;

const MAX_DIFF_DOCUMENTS = 100;

export interface HostActionsDeps {
  /** `context.extension.id`, for the settings filter. */
  extensionId: string;
  logger: Logger;
  showLogs(): void;
  piSettings(): PiSettings;
  /** The resolved Pi executable, or undefined when it cannot be found. */
  locatePi(): Promise<string | undefined>;
}

export interface HostActionsHandle {
  actions: HostActions;
  dispose(): void;
}

export function createHostActions(deps: HostActionsDeps): HostActionsHandle {
  const diffDocuments = new Map<string, string>();
  let diffCounter = 0;
  const subscriptions: vscode.Disposable[] = [
    vscode.workspace.registerTextDocumentContentProvider(READONLY_DIFF_SCHEME, {
      provideTextDocumentContent: (uri) => diffDocuments.get(uri.toString()) ?? "",
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === READONLY_DIFF_SCHEME) diffDocuments.delete(document.uri.toString());
    }),
  ];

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

    async openLink(url) {
      if (!isAllowedExternalLink(url)) {
        deps.logger.info(`refused to open a link: only http, https and mailto are allowed (${url.slice(0, 200)})`);
        return false;
      }
      return vscode.env.openExternal(vscode.Uri.parse(url, true));
    },

    async copyToClipboard(text) {
      await vscode.env.clipboard.writeText(text);
    },

    async openDiff(request: DiffRequest) {
      const id = String(++diffCounter);
      const name = path.basename(request.path) || "file";
      const left = vscode.Uri.from({ scheme: READONLY_DIFF_SCHEME, path: `/${id}/before/${name}` });
      const right = vscode.Uri.from({ scheme: READONLY_DIFF_SCHEME, path: `/${id}/after/${name}` });
      diffDocuments.set(left.toString(), request.before ?? "");
      diffDocuments.set(right.toString(), request.after);
      while (diffDocuments.size > MAX_DIFF_DOCUMENTS) {
        const oldest = diffDocuments.keys().next().value;
        if (oldest === undefined) break;
        diffDocuments.delete(oldest);
      }
      await vscode.commands.executeCommand("vscode.diff", left, right, request.title, { preview: true });
    },

    async openSettings(tab?: SettingsTab) {
      // The settings webview arrives in a later wave; until then, the extension's VS Code settings.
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

    notify(level, message) {
      const show =
        level === "error"
          ? vscode.window.showErrorMessage
          : level === "warning"
            ? vscode.window.showWarningMessage
            : vscode.window.showInformationMessage;
      void show(message);
    },
  };

  return {
    actions,
    dispose: () => {
      for (const subscription of subscriptions) subscription.dispose();
      diffDocuments.clear();
    },
  };
}
