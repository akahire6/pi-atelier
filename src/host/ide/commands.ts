// "Add to chat" commands: the editor selection (alt+l), files and folders (explorer, SCM, editor title), the
// terminal selection, and an `@path#Lx-Ly` reference typed into the composer. Each one reveals the chat and moves
// focus to its input. Registered by `registerChatCommands` (src/host/webview/commands.ts) with its helpers.

import { NS } from "@shared/identity";
import type { Intent } from "@shared/protocol/intents";
import * as vscode from "vscode";
import type { IntentResult } from "../ports";
import type { ChatHub, ChatSurface } from "../webview/chatHub";
import { displayPath, referenceText } from "./paths";
import { isFileDocument, selectionLines } from "./vscodeIde";

export const IDE_COMMANDS = {
  addSelectionToChat: `${NS}.addSelectionToChat`,
  addFileToChat: `${NS}.addFileToChat`,
  addTerminalSelectionToChat: `${NS}.addTerminalSelectionToChat`,
  insertMention: `${NS}.insertMention`,
} as const;

export interface IdeCommandDeps {
  hub: ChatHub;
  /** Runs an intent on a chat and shows a warning when it fails. */
  run(intent: Intent, surface?: ChatSurface): Promise<IntentResult | undefined>;
  /** Registers a command whose errors are logged and reported. */
  register(id: string, handler: (...args: never[]) => unknown): vscode.Disposable;
}

const ATTACHABLE_SCHEMES = new Set(["file", "vscode-remote"]);

/**
 * The resources a menu passed: explorer (`uri`, `uris[]`), SCM (resource states with `resourceUri`), editor title
 * (`uri`, context). Duplicates are dropped.
 */
export function resourcesFrom(args: readonly unknown[]): vscode.Uri[] {
  const out = new Map<string, vscode.Uri>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 2 || value === null || value === undefined) return;
    if (value instanceof vscode.Uri) {
      if (ATTACHABLE_SCHEMES.has(value.scheme)) out.set(value.toString(), value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (typeof value === "object") {
      const resource = (value as { resourceUri?: unknown }).resourceUri;
      if (resource instanceof vscode.Uri) visit(resource, depth + 1);
    }
  };
  for (const arg of args) visit(arg, 0);
  return [...out.values()];
}

export function registerIdeCommands(deps: IdeCommandDeps): vscode.Disposable[] {
  const { hub, run, register } = deps;

  /** Reveals the chat commands act on and returns it when it has a session. */
  const chat = async (): Promise<ChatSurface | undefined> => {
    const surface = await hub.ensureChat();
    return surface?.link.session ? surface : undefined;
  };
  const focus = (surface: ChatSurface) => surface.link.ui({ t: "focusInput" });

  return [
    register(IDE_COMMANDS.addSelectionToChat, async () => {
      const editor = vscode.window.activeTextEditor;
      const document = editor?.document;
      if (!editor || !isFileDocument(document)) {
        void vscode.window.showInformationMessage(vscode.l10n.t("Select some text in a file to add it to the chat."));
        return;
      }
      const surface = await chat();
      if (!surface) return;
      // Without a selection the file itself is added (as a path).
      const intent: Intent = editor.selection.isEmpty
        ? { kind: "attach.add", source: "file", path: document.uri.fsPath }
        : { kind: "attach.add", source: "selection" };
      const result = await run(intent, surface);
      if (result?.ok) focus(surface);
    }),

    register(IDE_COMMANDS.addFileToChat, async (...args: unknown[]) => {
      let targets = resourcesFrom(args);
      if (targets.length === 0) {
        const active = vscode.window.activeTextEditor?.document;
        if (isFileDocument(active)) targets = [active.uri];
      }
      if (targets.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t("Select a file to add to the chat."));
        return;
      }
      const surface = await chat();
      if (!surface) return;
      for (const target of targets) {
        let source: "file" | "folder" = "file";
        try {
          const stat = await vscode.workspace.fs.stat(target);
          if (stat.type & vscode.FileType.Directory) source = "folder";
        } catch {
          // Let the session report that it does not exist.
        }
        const result = await run({ kind: "attach.add", source, path: target.fsPath }, surface);
        if (!result?.ok) return;
      }
      focus(surface);
    }),

    register(IDE_COMMANDS.addTerminalSelectionToChat, async () => {
      if (!vscode.window.activeTerminal) {
        void vscode.window.showInformationMessage(vscode.l10n.t("Select text in a terminal to add it to the chat."));
        return;
      }
      const surface = await chat();
      if (!surface) return;
      const result = await run({ kind: "attach.add", source: "terminal" }, surface);
      if (result?.ok) focus(surface);
    }),

    register(IDE_COMMANDS.insertMention, async () => {
      const editor = vscode.window.activeTextEditor;
      const document = editor?.document;
      if (!editor || !isFileDocument(document)) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t("Open a file in the editor to mention it in the chat."),
        );
        return;
      }
      const surface = await chat();
      const session = surface?.link.session;
      if (!surface || !session) return;
      const display = displayPath(document.uri.fsPath, session.cwd);
      const text = editor.selection.isEmpty
        ? referenceText(display)
        : referenceText(display, { range: selectionLines(editor.selection) });
      surface.link.ui({ t: "insertText", text });
      focus(surface);
    }),
  ];
}
