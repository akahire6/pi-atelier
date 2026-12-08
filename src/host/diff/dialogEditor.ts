// "Open in editor" for a Pi extension's `editor` dialog (webview.md §11): the text opens as a virtual document with a
// "Done" code lens and editor-title action; Done, or closing the tab, answers the dialog with the text.
//
// The document lives on the `pia-dialog` scheme, in this module's memory only. An untitled document would be backed
// up by hot exit and come back as a document of its own in a later window, with the dialog's text (an incognito
// chat's included) kept on disk until the user discards it. Tabs of this scheme left from an earlier window have
// nothing behind them and are closed at start.

import { BRIDGE_PREFIX, NS } from "@shared/identity";
import * as vscode from "vscode";
import type { Logger } from "../ports";
import { fileNameOf } from "./documents";

export const DIALOG_DONE_COMMAND = `${NS}.dialog.done`;
/** True while the active editor holds a dialog's text. */
export const DIALOG_EDITOR_CONTEXT = `${NS}.editingDialogText`;
/** URI scheme of the dialog documents. */
export const DIALOG_SCHEME = `${BRIDGE_PREFIX}-dialog`;

export interface DialogEditor {
  edit(request: { title: string; text: string }): Promise<string | undefined>;
  dispose(): void;
}

interface Tracked {
  title: string;
  text: string;
  resolve(text: string | undefined): void;
}

/** The dialog documents: one in-memory file per open dialog, written only by the editor that shows it. */
class DialogFileSystem implements vscode.FileSystemProvider {
  private readonly files = new Map<string, { content: Uint8Array; ctime: number; mtime: number }>();
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  add(path: string, text: string): void {
    const now = Date.now();
    this.files.set(path, { content: new TextEncoder().encode(text), ctime: now, mtime: now });
  }

  remove(path: string): void {
    this.files.delete(path);
  }

  clear(): void {
    this.files.clear();
  }

  dispose(): void {
    this.files.clear();
    this.emitter.dispose();
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const file = this.files.get(uri.path);
    if (!file) throw vscode.FileSystemError.FileNotFound(uri);
    return { type: vscode.FileType.File, ctime: file.ctime, mtime: file.mtime, size: file.content.byteLength };
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const file = this.files.get(uri.path);
    if (!file) throw vscode.FileSystemError.FileNotFound(uri);
    return file.content;
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    const file = this.files.get(uri.path);
    if (!file) throw vscode.FileSystemError.FileNotFound(uri);
    file.content = new Uint8Array(content);
    file.mtime = Math.max(Date.now(), file.mtime + 1);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}

/** A file name for the tab: the dialog's title, as one harmless segment, as Markdown. */
export function dialogDocumentName(title: string): string {
  const base = fileNameOf(title.replace(/[\\/]/g, "-").slice(0, 60)).replace(/\.md$/i, "");
  return `${base}.md`;
}

export function createDialogEditor(deps: { logger: Logger }): DialogEditor {
  const tracked = new Map<string, Tracked>();
  const changes = new vscode.EventEmitter<void>();
  const files = new DialogFileSystem();
  let counter = 0;
  let contextOn = false;

  const finish = (key: string, text: string) => {
    const item = tracked.get(key);
    if (!item) return;
    tracked.delete(key);
    changes.fire();
    item.resolve(text);
  };

  const updateContext = () => {
    const uri = vscode.window.activeTextEditor?.document.uri.toString();
    const on = uri !== undefined && tracked.has(uri);
    if (on === contextOn) return;
    contextOn = on;
    void vscode.commands.executeCommand("setContext", DIALOG_EDITOR_CONTEXT, on);
  };

  const done = async (resource?: unknown) => {
    const uri = resource instanceof vscode.Uri ? resource : vscode.window.activeTextEditor?.document.uri;
    const key = uri?.toString();
    const item = key === undefined ? undefined : tracked.get(key);
    if (!uri || !key || !item) return;
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    finish(key, document?.getText() ?? item.text);
    // The text is answered: close the tab without asking to save the document.
    if (document) {
      await vscode.window.showTextDocument(document, { preview: false });
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
    }
    updateContext();
  };

  const lenses: vscode.CodeLensProvider = {
    onDidChangeCodeLenses: changes.event,
    provideCodeLenses(document) {
      const item = tracked.get(document.uri.toString());
      if (!item) return [];
      return [
        new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
          title: vscode.l10n.t("$(check) Done: answer “{0}”", item.title),
          command: DIALOG_DONE_COMMAND,
          arguments: [document.uri],
        }),
      ];
    },
  };

  const subscriptions: vscode.Disposable[] = [
    changes,
    vscode.workspace.registerFileSystemProvider(DIALOG_SCHEME, files, { isCaseSensitive: true }),
    files,
    vscode.languages.registerCodeLensProvider({ scheme: DIALOG_SCHEME }, lenses),
    vscode.commands.registerCommand(DIALOG_DONE_COMMAND, (resource?: unknown) => done(resource)),
    vscode.workspace.onDidChangeTextDocument((event) => {
      const item = tracked.get(event.document.uri.toString());
      if (item) item.text = event.document.getText();
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const key = document.uri.toString();
      const item = tracked.get(key);
      if (item) finish(key, item.text);
      if (document.uri.scheme === DIALOG_SCHEME) files.remove(document.uri.path);
    }),
    vscode.window.tabGroups.onDidChangeTabs((event) => {
      for (const tab of event.closed) {
        if (!(tab.input instanceof vscode.TabInputText)) continue;
        const key = tab.input.uri.toString();
        const item = tracked.get(key);
        if (item) finish(key, item.text);
      }
      updateContext();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => updateContext()),
  ];

  // Dialog tabs restored from an earlier window have nothing behind them any more.
  const stale = vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === DIALOG_SCHEME),
  );
  if (stale.length > 0) void Promise.resolve(vscode.window.tabGroups.close(stale, true)).catch(() => {});

  return {
    async edit(request) {
      counter += 1;
      const uri = vscode.Uri.from({ scheme: DIALOG_SCHEME, path: `/${counter}/${dialogDocumentName(request.title)}` });
      files.add(uri.path, request.text);
      let document: vscode.TextDocument;
      try {
        document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document, { preview: false });
      } catch (error) {
        files.remove(uri.path);
        deps.logger.warn("opening a dialog's text in an editor failed", error);
        return undefined;
      }
      const key = document.uri.toString();
      const result = new Promise<string | undefined>((resolve) => {
        tracked.set(key, { title: request.title, text: document.getText(), resolve });
      });
      changes.fire();
      updateContext();
      return result;
    },
    dispose() {
      for (const item of tracked.values()) item.resolve(undefined);
      tracked.clear();
      for (const subscription of subscriptions) subscription.dispose();
      files.clear();
    },
  };
}
