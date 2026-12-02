// An IdeContext without an editor: workspace files from the disk, nothing selected, no problems, no terminal.
// Used when the session has no VS Code adapter (tests, and a safe default), and as a base for test fakes.

import fs from "node:fs/promises";
import { FileIndex, type WalkFs } from "./files";
import { DEFAULT_IDE_SETTINGS, type IdeContext, type IdeSettings } from "./types";

/** Default `files.exclude` of VS Code. */
export const DEFAULT_FILES_EXCLUDE: Record<string, boolean> = {
  "**/.git": true,
  "**/.svn": true,
  "**/.hg": true,
  "**/.DS_Store": true,
  "**/Thumbs.db": true,
};

export async function statPath(abs: string): Promise<"file" | "folder" | undefined> {
  try {
    const stat = await fs.stat(abs);
    return stat.isDirectory() ? "folder" : stat.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

export interface NodeIdeOptions {
  roots(): string[];
  settings?(): IdeSettings;
  fs?: WalkFs;
}

export function createNodeIdeContext(options: NodeIdeOptions): IdeContext {
  const settings = options.settings ?? (() => DEFAULT_IDE_SETTINGS);
  const index = new FileIndex({
    ...(options.fs ? { fs: options.fs } : {}),
    roots: options.roots,
    respectGitIgnore: () => settings().respectGitIgnore,
    excludes: () => DEFAULT_FILES_EXCLUDE,
    ttlMs: 10_000,
  });
  return {
    settings,
    selection: () => undefined,
    activeFile: () => undefined,
    diagnostics: () => [],
    activeTerminalName: () => undefined,
    terminalSelection: async () => undefined,
    workspaceEntries: ({ deadline }) => index.get(deadline),
    openFiles: () => [],
    recentFiles: () => [],
    symbols: async () => [],
    stat: statPath,
    onDidChange: () => () => {},
  };
}
