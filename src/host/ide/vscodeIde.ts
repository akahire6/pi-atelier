// VS Code adapter of the IdeContext port. Thin: it reads editor state, settings, problems, the terminal selection,
// symbols and the workspace folders, and forwards change events (debounced). The logic lives in the vscode-free
// modules next to it.

import { NS } from "@shared/identity";
import * as vscode from "vscode";
import type { Logger } from "../ports";
import { FileIndex } from "./files";
import { DEFAULT_FILES_EXCLUDE, statPath } from "./nodeIde";
import {
  ATTACH_POLICIES,
  type AttachPolicy,
  DEFAULT_IDE_SETTINGS,
  type IdeActiveFile,
  type IdeChange,
  type IdeContext,
  type IdeDiagnostic,
  type IdeSelection,
  type IdeSettings,
  type IdeSeverity,
  type IdeSymbol,
  type IdeTerminalSelection,
  type WorkspaceEntries,
} from "./types";

/** Editors whose documents the model can read from disk. */
export function isFileDocument(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
  return document !== undefined && document.uri.scheme === "file" && !document.isClosed;
}

/** 1-based inclusive lines of a selection; a selection that ends at column 0 does not include that line. */
export function selectionLines(selection: vscode.Selection | vscode.Range): { start: number; end: number } {
  let end = selection.end.line;
  if (selection.end.character === 0 && end > selection.start.line) end--;
  return { start: selection.start.line + 1, end: end + 1 };
}

const SETTINGS_SECTION = `${NS}.context`;
const RECENT_MAX = 50;
const DEBOUNCE_MS: Record<IdeChange, number> = { selection: 150, activeFile: 50, settings: 0 };

function policy(value: unknown, fallback: AttachPolicy): AttachPolicy {
  return typeof value === "string" && (ATTACH_POLICIES as readonly string[]).includes(value)
    ? (value as AttachPolicy)
    : fallback;
}

function severity(value: vscode.DiagnosticSeverity): IdeSeverity {
  switch (value) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    default:
      return "hint";
  }
}

function toDiagnostic(abs: string, d: vscode.Diagnostic): IdeDiagnostic {
  const out: IdeDiagnostic = {
    abs,
    line: d.range.start.line + 1,
    column: d.range.start.character + 1,
    severity: severity(d.severity),
    message: d.message,
  };
  if (d.source) out.source = d.source;
  const code = typeof d.code === "object" && d.code !== null ? d.code.value : d.code;
  if (code !== undefined && code !== "") out.code = String(code);
  return out;
}

export interface VscodeIdeOptions {
  logger: Logger;
}

class VscodeIde implements IdeContext, vscode.Disposable {
  private document: vscode.TextDocument | undefined;
  private selected: vscode.Selection | undefined;
  private readonly recent: string[] = [];
  private readonly listeners = new Set<(change: IdeChange) => void>();
  private readonly timers = new Map<IdeChange, ReturnType<typeof setTimeout>>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly index: FileIndex;
  private invalidateTimer: ReturnType<typeof setTimeout> | undefined;
  private clipboardLock: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: VscodeIdeOptions) {
    this.track(vscode.window.activeTextEditor);
    this.index = new FileIndex({
      roots: () =>
        (vscode.workspace.workspaceFolders ?? [])
          .filter((folder) => folder.uri.scheme === "file")
          .map((folder) => folder.uri.fsPath),
      respectGitIgnore: () => this.settings().respectGitIgnore,
      excludes: (root) =>
        vscode.workspace.getConfiguration("files", vscode.Uri.file(root)).get<Record<string, unknown>>("exclude") ??
        DEFAULT_FILES_EXCLUDE,
    });
    const watcher = vscode.workspace.createFileSystemWatcher("**/*", false, true, false);
    this.disposables.push(
      watcher,
      watcher.onDidCreate(() => this.invalidateSoon()),
      watcher.onDidDelete(() => this.invalidateSoon()),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (!editor || !isFileDocument(editor.document)) return;
        this.track(editor);
        this.fire("activeFile");
        this.fire("selection");
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (!isFileDocument(event.textEditor.document)) return;
        const switched = event.textEditor.document !== this.document;
        this.track(event.textEditor);
        if (switched) this.fire("activeFile");
        this.fire("selection");
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => {
        if (this.document && !this.isOpenInTab(this.document.uri)) {
          this.fire("activeFile");
          this.fire("selection");
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (document !== this.document) return;
        this.fire("activeFile");
        this.fire("selection");
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SETTINGS_SECTION)) this.fire("settings");
        if (
          event.affectsConfiguration("files.exclude") ||
          event.affectsConfiguration(`${SETTINGS_SECTION}.respectGitIgnore`)
        )
          this.index.invalidate();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.index.invalidate()),
    );
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (this.invalidateTimer !== undefined) clearTimeout(this.invalidateTimer);
    this.listeners.clear();
  }

  // --- editor -----------------------------------------------------------------------------------

  private track(editor: vscode.TextEditor | undefined): void {
    if (!editor || !isFileDocument(editor.document)) return;
    this.document = editor.document;
    this.selected = editor.selection;
    const abs = editor.document.uri.fsPath;
    const at = this.recent.indexOf(abs);
    if (at !== 0) {
      if (at > 0) this.recent.splice(at, 1);
      this.recent.unshift(abs);
      if (this.recent.length > RECENT_MAX) this.recent.length = RECENT_MAX;
    }
  }

  private isOpenInTab(uri: vscode.Uri): boolean {
    const key = uri.toString();
    return vscode.window.tabGroups.all.some((group) =>
      group.tabs.some((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key),
    );
  }

  /** The tracked document while it is still open in a tab. */
  private liveDocument(): vscode.TextDocument | undefined {
    const document = this.document;
    if (!isFileDocument(document) || !this.isOpenInTab(document.uri)) return undefined;
    return document;
  }

  settings(): IdeSettings {
    const config = vscode.workspace.getConfiguration(SETTINGS_SECTION);
    const maxTokens = config.get<unknown>("selectionAutoMaxTokens");
    const respect = config.get<unknown>("respectGitIgnore");
    return {
      attachSelection: policy(config.get("attachSelection"), DEFAULT_IDE_SETTINGS.attachSelection),
      attachActiveFile: policy(config.get("attachActiveFile"), DEFAULT_IDE_SETTINGS.attachActiveFile),
      selectionAutoMaxTokens:
        typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens >= 0
          ? Math.floor(maxTokens)
          : DEFAULT_IDE_SETTINGS.selectionAutoMaxTokens,
      respectGitIgnore: typeof respect === "boolean" ? respect : DEFAULT_IDE_SETTINGS.respectGitIgnore,
    };
  }

  selection(): IdeSelection | undefined {
    const document = this.liveDocument();
    const selection = this.selected;
    if (!document || !selection || selection.isEmpty) return undefined;
    const text = document.getText(new vscode.Range(selection.start, selection.end));
    if (text.trim() === "") return undefined;
    const lines = selectionLines(selection);
    return { abs: document.uri.fsPath, ...lines, text, languageId: document.languageId };
  }

  activeFile(): IdeActiveFile | undefined {
    const document = this.liveDocument();
    return document ? { abs: document.uri.fsPath, languageId: document.languageId } : undefined;
  }

  diagnostics(abs?: string): IdeDiagnostic[] {
    if (abs !== undefined) {
      return vscode.languages.getDiagnostics(vscode.Uri.file(abs)).map((d) => toDiagnostic(abs, d));
    }
    const out: IdeDiagnostic[] = [];
    for (const [uri, list] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== "file") continue;
      for (const d of list) out.push(toDiagnostic(uri.fsPath, d));
    }
    return out;
  }

  // --- terminal ---------------------------------------------------------------------------------

  activeTerminalName(): string | undefined {
    return vscode.window.activeTerminal?.name;
  }

  terminalSelection(): Promise<IdeTerminalSelection | undefined> {
    const run = this.clipboardLock.then(() => this.readTerminalSelection());
    this.clipboardLock = run.catch(() => undefined);
    return run;
  }

  private async readTerminalSelection(): Promise<IdeTerminalSelection | undefined> {
    const terminal = vscode.window.activeTerminal;
    if (!terminal) return undefined;
    const name = terminal.name;
    // Newer VS Code versions expose the selection directly.
    const direct = (terminal as { selection?: unknown }).selection;
    if (typeof direct === "string") return direct.trim() === "" ? undefined : { text: direct, name };
    // Otherwise copy it through the clipboard, then put the user's clipboard back.
    const previous = await vscode.env.clipboard.readText();
    const marker = `pia-terminal-selection-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      await vscode.env.clipboard.writeText(marker);
      await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
      const copied = await vscode.env.clipboard.readText();
      return copied === marker || copied.trim() === "" ? undefined : { text: copied, name };
    } catch (error) {
      this.options.logger.warn("reading the terminal selection failed", error);
      return undefined;
    } finally {
      await vscode.env.clipboard.writeText(previous);
    }
  }

  // --- files and symbols ------------------------------------------------------------------------

  workspaceEntries(options: { deadline: number }): Promise<WorkspaceEntries> {
    return this.index.get(options.deadline);
  }

  private invalidateSoon(): void {
    if (this.invalidateTimer !== undefined) return;
    this.invalidateTimer = setTimeout(() => {
      this.invalidateTimer = undefined;
      this.index.invalidate();
    }, 500);
  }

  openFiles(): string[] {
    const open = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === "file") open.add(tab.input.uri.fsPath);
      }
    }
    const rank = (abs: string) => {
      const at = this.recent.indexOf(abs);
      return at === -1 ? RECENT_MAX : at;
    };
    return [...open].sort((a, b) => rank(a) - rank(b));
  }

  recentFiles(): string[] {
    return [...this.recent];
  }

  async symbols(query: string, timeoutMs: number): Promise<IdeSymbol[]> {
    if (query.trim() === "") return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<IdeSymbol[]>((resolve) => {
      timer = setTimeout(() => resolve([]), Math.max(0, timeoutMs));
    });
    const work = Promise.resolve(
      vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
        "vscode.executeWorkspaceSymbolProvider",
        query,
      ),
    ).then(
      (list) =>
        (list ?? [])
          .filter((symbol) => symbol.location?.uri?.scheme === "file")
          .slice(0, 50)
          .map((symbol) => {
            const lines = selectionLines(symbol.location.range);
            const out: IdeSymbol = { name: symbol.name, abs: symbol.location.uri.fsPath, ...lines };
            if (symbol.containerName) out.container = symbol.containerName;
            return out;
          }),
      (error: unknown) => {
        this.options.logger.debug("workspace symbol search failed", error);
        return [] as IdeSymbol[];
      },
    );
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  stat(abs: string): Promise<"file" | "folder" | undefined> {
    return statPath(abs);
  }

  // --- events -----------------------------------------------------------------------------------

  onDidChange(listener: (change: IdeChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private fire(change: IdeChange): void {
    const pending = this.timers.get(change);
    if (pending !== undefined) clearTimeout(pending);
    this.timers.set(
      change,
      setTimeout(() => {
        this.timers.delete(change);
        for (const listener of [...this.listeners]) {
          try {
            listener(change);
          } catch (error) {
            this.options.logger.error("IDE context listener failed", error);
          }
        }
      }, DEBOUNCE_MS[change]),
    );
  }
}

/** The editor context for chat sessions (`SessionDeps.ide`). Dispose it with the extension. */
export function createVscodeIdeContext(options: VscodeIdeOptions): IdeContext & vscode.Disposable {
  return new VscodeIde(options);
}
