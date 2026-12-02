// The IDE context port: what a chat session may know about the editor (selection, active file, problems, the
// terminal selection, workspace files and symbols). Implemented by `vscodeIde.ts` (VS Code) and `nodeIde.ts`
// (files only, no editor), and by fakes in tests. Nothing here imports `vscode`.

import type { Unsubscribe } from "../ports";

/** How an editor fact reaches the tray: never, as a dimmed suggestion, or attached (`on`). */
export type AttachPolicy = "off" | "suggest" | "auto";
export const ATTACH_POLICIES: readonly AttachPolicy[] = ["off", "suggest", "auto"];

/** `piAtelier.context.*` settings. */
export interface IdeSettings {
  /** `context.attachSelection`: the editor selection (default `auto`). */
  attachSelection: AttachPolicy;
  /** `context.attachActiveFile`: the active file, sent as a path (default `suggest`). */
  attachActiveFile: AttachPolicy;
  /** `context.selectionAutoMaxTokens`: larger selections arrive as a suggestion instead of `on`. */
  selectionAutoMaxTokens: number;
  /** `context.respectGitIgnore`: `@` search leaves out files matched by `.gitignore`. */
  respectGitIgnore: boolean;
}

export const DEFAULT_IDE_SETTINGS: IdeSettings = {
  attachSelection: "auto",
  attachActiveFile: "suggest",
  selectionAutoMaxTokens: 8000,
  respectGitIgnore: true,
};

/** The primary selection of the last focused file editor. Lines are 1-based and inclusive. */
export interface IdeSelection {
  /** Absolute path of the file. */
  abs: string;
  start: number;
  end: number;
  text: string;
  /** VS Code language id (`typescript`, `python`…). */
  languageId?: string;
}

export interface IdeActiveFile {
  abs: string;
  languageId?: string;
}

export type IdeSeverity = "error" | "warning" | "info" | "hint";

export interface IdeDiagnostic {
  abs: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  severity: IdeSeverity;
  message: string;
  /** Who reported it (`ts`, `eslint`). */
  source?: string;
  code?: string;
}

export interface IdeSymbol {
  name: string;
  /** Enclosing symbol (a class name), when the provider gives one. */
  container?: string;
  abs: string;
  /** 1-based inclusive line range of the symbol. */
  start: number;
  end: number;
}

export interface IdeTerminalSelection {
  text: string;
  /** Terminal name (`zsh`, `npm: test`). */
  name?: string;
}

export interface IdeFileEntry {
  abs: string;
  kind: "file" | "folder";
}

export interface WorkspaceEntries {
  entries: IdeFileEntry[];
  /** False when the walk was cut by the deadline or the entry limit; a later call may return more. */
  complete: boolean;
}

/** What changed: the session re-reads the matching facts. */
export type IdeChange = "selection" | "activeFile" | "settings";

export interface IdeContext {
  settings(): IdeSettings;
  /** The selection of the last focused file editor while its tab is open; undefined when it is empty. */
  selection(): IdeSelection | undefined;
  /** The active file editor, or the last focused one while its tab is open. */
  activeFile(): IdeActiveFile | undefined;
  /** Problems of one file, or of the whole workspace when `abs` is omitted. */
  diagnostics(abs?: string): IdeDiagnostic[];
  /** Name of the active terminal, when there is one (the `@` popup offers "Terminal" only then). */
  activeTerminalName(): string | undefined;
  /** The text selected in the active terminal. May touch the clipboard briefly (and restore it). */
  terminalSelection(): Promise<IdeTerminalSelection | undefined>;
  /** Files and folders of the workspace for `@` search, honoring `files.exclude` and `.gitignore`. */
  workspaceEntries(options: { deadline: number }): Promise<WorkspaceEntries>;
  /** Absolute paths of the files open in editor tabs, most recently used first. */
  openFiles(): string[];
  /** Absolute paths of recently focused files, most recent first (may include closed ones). */
  recentFiles(): string[];
  /** Workspace symbols matching `query` (the workspace symbol provider). Resolves [] after `timeoutMs`. */
  symbols(query: string, timeoutMs: number): Promise<IdeSymbol[]>;
  /** What is at `abs`, or undefined when nothing is. */
  stat(abs: string): Promise<"file" | "folder" | undefined>;
  onDidChange(listener: (change: IdeChange) => void): Unsubscribe;
}
