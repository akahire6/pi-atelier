// "Open in editor" for a Pi extension's `editor` dialog (webview.md §11): the text opens in an untitled document
// with a "Done" code lens and editor-title action; Done, or closing the tab, answers the dialog with the text.

import { NS } from "@shared/identity";
import * as vscode from "vscode";
import type { Logger } from "../ports";

export const DIALOG_DONE_COMMAND = `${NS}.dialog.done`;
/** True while the active editor holds a dialog's text. */
export const DIALOG_EDITOR_CONTEXT = `${NS}.editingDialogText`;

export interface DialogEditor {
  edit(request: { title: string; text: string }): Promise<string | undefined>;
  dispose(): void;
}

interface Tracked {
  title: string;
  text: string;
  resolve(text: string | undefined): void;
}

export function createDialogEditor(deps: { logger: Logger }): DialogEditor {
  const tracked = new Map<string, Tracked>();
  const changes = new vscode.EventEmitter<void>();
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
    // The text is answered: close the tab without asking to save the untitled document.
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
    vscode.languages.registerCodeLensProvider({ scheme: "untitled" }, lenses),
    vscode.commands.registerCommand(DIALOG_DONE_COMMAND, (resource?: unknown) => done(resource)),
    vscode.workspace.onDidChangeTextDocument((event) => {
      const item = tracked.get(event.document.uri.toString());
      if (item) item.text = event.document.getText();
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const key = document.uri.toString();
      const item = tracked.get(key);
      if (item) finish(key, item.text);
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

  return {
    async edit(request) {
      let document: vscode.TextDocument;
      try {
        document = await vscode.workspace.openTextDocument({ content: request.text, language: "markdown" });
        await vscode.window.showTextDocument(document, { preview: false });
      } catch (error) {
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
    },
  };
}
