// VS Code adapter of the native diff (docs/design/core.md §6.2, webview.md §8): a writable FileSystemProvider on
// the `pia-diff` scheme over `DiffDocuments`, the Accept / Reject commands of the editor title bar (and
// ctrl/cmd+enter, ctrl/cmd+shift+backspace), and the `piAtelier.viewingProposedDiff` context key. Thin: the logic
// is in ./documents.

import { DIFF_SCHEME, NS } from "@shared/identity";
import * as vscode from "vscode";
import { showInformationMessage } from "../notifications";
import type { DiffRequest, Logger } from "../ports";
import { DiffDocuments, type OpenDiff } from "./documents";

export const DIFF_COMMANDS = {
  accept: `${NS}.approval.acceptDiff`,
  reject: `${NS}.approval.rejectDiff`,
} as const;

/** True while the active editor is a proposal that can still be accepted or rejected. */
export const PROPOSED_DIFF_CONTEXT = `${NS}.viewingProposedDiff`;

export interface DiffEditor {
  openDiff(request: DiffRequest): Promise<void>;
  /**
   * Puts a recomputed proposal into its open editor without revealing it; a right side the user changed keeps their
   * text. False when it is not open.
   */
  refreshDiff(request: DiffRequest): boolean;
  /** The user's version of the undecided proposal `key` (unsaved changes included), when they changed it. */
  editedProposal(key: string): string | undefined;
  closeDiff(key: string): void;
  dispose(): void;
}

/** False under the unit-test stub of `vscode`, which has no file system providers. */
export function diffEditorSupported(): boolean {
  return (
    typeof (vscode.workspace as { registerFileSystemProvider?: unknown }).registerFileSystemProvider === "function"
  );
}

class DiffFileSystem implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  private readonly unsubscribe: () => void;

  constructor(private readonly docs: DiffDocuments) {
    this.unsubscribe = docs.onDidChange((paths) =>
      this.emitter.fire(
        paths.map((p) => ({
          type: vscode.FileChangeType.Changed,
          uri: vscode.Uri.from({ scheme: DIFF_SCHEME, path: p }),
        })),
      ),
    );
  }

  dispose(): void {
    this.unsubscribe();
    this.emitter.dispose();
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const stat = this.docs.stat(uri.path);
    if (!stat) throw vscode.FileSystemError.FileNotFound(uri);
    return {
      type: vscode.FileType.File,
      ctime: stat.ctime,
      mtime: stat.mtime,
      size: stat.size,
      ...(stat.readonly ? { permissions: vscode.FilePermission.Readonly } : {}),
    };
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const content = this.docs.read(uri.path);
    if (!content) throw vscode.FileSystemError.FileNotFound(uri);
    return content;
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    const result = this.docs.write(uri.path, content);
    if (result === "notFound") throw vscode.FileSystemError.FileNotFound(uri);
    if (result === "readonly") throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}

const sideUri = (path: string) => vscode.Uri.from({ scheme: DIFF_SCHEME, path });

function tabUris(tab: vscode.Tab): vscode.Uri[] {
  const input = tab.input;
  if (input instanceof vscode.TabInputTextDiff) return [input.original, input.modified];
  if (input instanceof vscode.TabInputText) return [input.uri];
  return [];
}

export function createDiffEditor(deps: { logger: Logger }): DiffEditor {
  const docs = new DiffDocuments();
  const provider = new DiffFileSystem(docs);
  let proposalActive = false;

  const setContext = (value: boolean) => {
    if (value === proposalActive) return;
    proposalActive = value;
    void vscode.commands.executeCommand("setContext", PROPOSED_DIFF_CONTEXT, value);
  };

  const updateContext = () => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    let active = false;
    if (input instanceof vscode.TabInputTextDiff && input.modified.scheme === DIFF_SCHEME) {
      const diff = docs.diffOf(input.modified.path);
      active = diff?.proposal === true && !diff.decided;
    }
    setContext(active);
  };

  /** The diff a command acts on: its argument, the active diff tab, or the active editor. */
  const targetDiff = (resource: unknown): OpenDiff | undefined => {
    const candidates: vscode.Uri[] = [];
    if (resource instanceof vscode.Uri) candidates.push(resource);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (tab) candidates.push(...tabUris(tab));
    const editor = vscode.window.activeTextEditor;
    if (editor) candidates.push(editor.document.uri);
    for (const uri of candidates) {
      if (uri.scheme !== DIFF_SCHEME) continue;
      const diff = docs.diffOf(uri.path);
      if (diff) return diff;
    }
    return undefined;
  };

  /** The open document of a proposal's right side, if any. */
  const rightDocument = (diff: OpenDiff) =>
    vscode.workspace.textDocuments.find(
      (document) => document.uri.scheme === DIFF_SCHEME && document.uri.path === diff.right,
    );

  /** Stores unsaved edits of a proposal's right side in the virtual file, so that it keeps them. */
  const keepEdits = async (diff: OpenDiff | undefined) => {
    const right = diff?.proposal && !diff.decided ? rightDocument(diff) : undefined;
    if (right?.isDirty) await right.save().then(undefined, () => false);
  };

  const closeTabs = async (diff: OpenDiff) => {
    const paths = new Set([diff.left, diff.right]);
    // Unsaved edits of the proposal go into the virtual file, so that closing does not ask to save.
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === DIFF_SCHEME && paths.has(document.uri.path) && document.isDirty) {
        await document.save().then(undefined, () => false);
      }
    }
    const tabs = vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.filter((tab) => tabUris(tab).some((uri) => uri.scheme === DIFF_SCHEME && paths.has(uri.path))),
    );
    if (tabs.length > 0) await vscode.window.tabGroups.close(tabs, true);
  };

  const closeDiff = (key: string) => {
    const diff = docs.get(key);
    if (!diff) return;
    void closeTabs(diff)
      .catch((error: unknown) => deps.logger.warn("closing a diff editor failed", error))
      .finally(() => {
        docs.close(key);
        updateContext();
      });
  };

  const decide = async (accept: boolean, resource: unknown) => {
    const diff = targetDiff(resource);
    if (!diff?.proposal || diff.decided) {
      void showInformationMessage(vscode.l10n.t("This diff has no proposal waiting for a decision."));
      return;
    }
    const text = accept ? rightDocument(diff)?.getText() : undefined;
    docs.decide(diff.key, accept, text);
    closeDiff(diff.key);
  };

  const subscriptions: vscode.Disposable[] = [
    vscode.workspace.registerFileSystemProvider(DIFF_SCHEME, provider, { isCaseSensitive: true }),
    provider,
    vscode.commands.registerCommand(DIFF_COMMANDS.accept, (resource?: unknown) => decide(true, resource)),
    vscode.commands.registerCommand(DIFF_COMMANDS.reject, (resource?: unknown) => decide(false, resource)),
    vscode.window.onDidChangeActiveTextEditor(() => updateContext()),
    vscode.window.tabGroups.onDidChangeTabs(() => updateContext()),
  ];

  // Diff tabs restored from an earlier window have nothing behind them any more.
  const stale = vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter((tab) => tabUris(tab).some((uri) => uri.scheme === DIFF_SCHEME)),
  );
  if (stale.length > 0) void Promise.resolve(vscode.window.tabGroups.close(stale, true)).catch(() => {});

  return {
    async openDiff(request: DiffRequest) {
      // Opening the same proposal again keeps what the user typed into it.
      if (request.key !== undefined) await keepEdits(docs.get(request.key));
      const diff = docs.open(request);
      const title = diff.proposal
        ? vscode.l10n.t("{0} (current ↔ proposed by Pi)", diff.title)
        : vscode.l10n.t("{0} (before ↔ after Pi's change)", diff.title);
      await vscode.commands.executeCommand("vscode.diff", sideUri(diff.left), sideUri(diff.right), title, {
        preview: !diff.proposal,
      });
      updateContext();
    },
    refreshDiff(request: DiffRequest): boolean {
      const current = request.key === undefined ? undefined : docs.get(request.key);
      if (!current?.proposal || current.decided) return false;
      const apply = () => {
        docs.refresh(request);
        updateContext();
      };
      // An open proposed side with unsaved edits would not reload from the provider: those edits are the user's
      // version, which the refresh keeps. Saved into the virtual file first, the right side then does not change
      // underneath the editor; only the current side and the agent's proposal do.
      const right = rightDocument(current);
      if (!right?.isDirty) {
        apply();
        return true;
      }
      void keepEdits(current)
        .catch((error: unknown) => deps.logger.warn("keeping the edited proposal failed", error))
        .finally(apply);
      return true;
    },
    editedProposal(key: string): string | undefined {
      const diff = docs.get(key);
      if (!diff?.proposal || diff.decided) return undefined;
      return docs.editedText(key, rightDocument(diff)?.getText());
    },
    closeDiff,
    dispose() {
      for (const subscription of subscriptions) subscription.dispose();
      setContext(false);
    },
  };
}
