// A scriptable IdeContext for tests. Not used by production code.

import path from "node:path";
import {
  DEFAULT_IDE_SETTINGS,
  type IdeActiveFile,
  type IdeChange,
  type IdeContext,
  type IdeDiagnostic,
  type IdeFileEntry,
  type IdeSelection,
  type IdeSettings,
  type IdeSymbol,
  type IdeTerminalSelection,
  type WorkspaceEntries,
} from "./types";

export class FakeIde implements IdeContext {
  settingsValue: IdeSettings = { ...DEFAULT_IDE_SETTINGS };
  selectionValue: IdeSelection | undefined;
  activeValue: IdeActiveFile | undefined;
  problems: IdeDiagnostic[] = [];
  terminal: IdeTerminalSelection | undefined;
  terminalName: string | undefined;
  /** Workspace entries; folders are derived from file paths when `folders` is true. */
  entries: IdeFileEntry[] = [];
  complete = true;
  open: string[] = [];
  recent: string[] = [];
  symbolList: IdeSymbol[] = [];
  /** Paths that exist (files); folders of these exist too. */
  existing = new Set<string>();
  readonly calls: string[] = [];
  private readonly listeners = new Set<(change: IdeChange) => void>();

  /** Declares files (absolute paths): they exist, and they and their folders are listed under `root`. */
  withFiles(root: string, files: readonly string[]): this {
    const folders = new Set<string>();
    for (const rel of files) {
      const abs = path.join(root, rel);
      this.existing.add(abs);
      this.entries.push({ abs, kind: "file" });
      let dir = path.dirname(abs);
      while (dir.startsWith(root) && dir !== root) {
        folders.add(dir);
        dir = path.dirname(dir);
      }
    }
    for (const folder of folders) this.entries.push({ abs: folder, kind: "folder" });
    return this;
  }

  settings(): IdeSettings {
    return this.settingsValue;
  }
  selection(): IdeSelection | undefined {
    return this.selectionValue;
  }
  activeFile(): IdeActiveFile | undefined {
    return this.activeValue;
  }
  diagnostics(abs?: string): IdeDiagnostic[] {
    return abs === undefined ? [...this.problems] : this.problems.filter((d) => d.abs === abs);
  }
  activeTerminalName(): string | undefined {
    return this.terminalName;
  }
  async terminalSelection(): Promise<IdeTerminalSelection | undefined> {
    this.calls.push("terminalSelection");
    return this.terminal;
  }
  async workspaceEntries(_options: { deadline: number }): Promise<WorkspaceEntries> {
    return { entries: [...this.entries], complete: this.complete };
  }
  openFiles(): string[] {
    return [...this.open];
  }
  recentFiles(): string[] {
    return [...this.recent];
  }
  async symbols(query: string, _timeoutMs: number): Promise<IdeSymbol[]> {
    this.calls.push(`symbols:${query}`);
    return this.symbolList.filter((s) => s.name.toLowerCase().includes(query.toLowerCase()));
  }
  async stat(abs: string): Promise<"file" | "folder" | undefined> {
    if (this.existing.has(abs)) return "file";
    const prefix = abs.endsWith(path.sep) ? abs : `${abs}${path.sep}`;
    for (const file of this.existing) if (file.startsWith(prefix)) return "folder";
    return undefined;
  }
  onDidChange(listener: (change: IdeChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Sets editor state and notifies listeners, like the adapter after its debounce. */
  select(selection: IdeSelection | undefined): void {
    this.selectionValue = selection;
    this.fire("selection");
  }
  activate(file: IdeActiveFile | undefined): void {
    this.activeValue = file;
    this.fire("activeFile");
  }
  configure(settings: Partial<IdeSettings>): void {
    this.settingsValue = { ...this.settingsValue, ...settings };
    this.fire("settings");
  }
  fire(change: IdeChange): void {
    for (const listener of [...this.listeners]) listener(change);
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

/** A selection of `lines` lines starting at `start` in `abs`. */
export function selectionOf(abs: string, start: number, lines: string[], languageId = "typescript"): IdeSelection {
  return { abs, start, end: start + lines.length - 1, text: lines.join("\n"), languageId };
}
