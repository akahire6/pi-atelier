// The workspace file list behind `@` search: a breadth-first walk of the workspace folders that honors
// `files.exclude` and (optionally) `.gitignore`, bounded by an entry limit and a time budget, cached by
// `FileIndex` and refreshed in the background. No `vscode` here: the file system and settings are injected.

import fs from "node:fs/promises";
import path from "node:path";
import { compileExcludes, type ExcludeRule, type IgnoreLevel, isExcluded, isIgnored, parseGitignore } from "./glob";
import type { IdeFileEntry, WorkspaceEntries } from "./types";

export interface WalkDirent {
  name: string;
  kind: "file" | "folder" | "other";
}

/** The file system as the walker sees it. */
export interface WalkFs {
  readdir(dir: string): Promise<WalkDirent[]>;
  /** Text of a small file, or undefined when it cannot be read. */
  readText(file: string): Promise<string | undefined>;
}

export const nodeWalkFs: WalkFs = {
  async readdir(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      // Symbolic links are listed as files and never followed (no cycles, no walking out of the workspace).
      kind: entry.isDirectory() ? "folder" : entry.isFile() || entry.isSymbolicLink() ? "file" : "other",
    }));
  },
  async readText(file) {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
      return await fs.readFile(file, "utf8");
    } catch {
      return undefined;
    }
  },
};

/** Folders that are never listed, whatever the settings say. */
const ALWAYS_SKIPPED = new Set([".git", ".hg", ".svn"]);

export interface WalkOptions {
  roots: readonly string[];
  respectGitIgnore: boolean;
  /** `files.exclude` of a root folder (glob → `true` / `{ when }`). */
  excludes(root: string): Record<string, unknown> | undefined;
  /** Stop after this many entries. */
  maxEntries: number;
  /** Stop when `now()` passes this time. */
  stopAt: number;
  now(): number;
  /** Concurrent directory reads. */
  concurrency?: number;
  /** Called with every entry as soon as it is found (so a caller can show partial results). */
  onEntry?(entry: IdeFileEntry): void;
}

interface DirTask {
  root: string;
  rel: string;
  ignores: IgnoreLevel[];
  excludes: ExcludeRule[];
}

/** Walks the roots breadth first. `complete` is false when the limit or the deadline cut the walk. */
export async function walkWorkspace(walkFs: WalkFs, options: WalkOptions): Promise<WorkspaceEntries> {
  const entries: IdeFileEntry[] = [];
  const queue: DirTask[] = [];
  for (const root of options.roots) {
    let ignores: IgnoreLevel[] = [];
    if (options.respectGitIgnore) {
      const info = await walkFs.readText(path.join(root, ".git", "info", "exclude"));
      if (info) ignores = [{ base: "", rules: parseGitignore(info) }];
    }
    queue.push({ root, rel: "", ignores, excludes: compileExcludes(options.excludes(root)) });
  }
  let cut = false;
  const stop = () => cut || entries.length >= options.maxEntries || options.now() > options.stopAt;

  const visit = async (task: DirTask): Promise<void> => {
    const dir = task.rel === "" ? task.root : path.join(task.root, ...task.rel.split("/"));
    let listing: WalkDirent[];
    try {
      listing = await walkFs.readdir(dir);
    } catch {
      return;
    }
    let ignores = task.ignores;
    if (options.respectGitIgnore && listing.some((d) => d.name === ".gitignore" && d.kind === "file")) {
      const text = await walkFs.readText(path.join(dir, ".gitignore"));
      if (text) ignores = [...ignores, { base: task.rel, rules: parseGitignore(text) }];
    }
    const names = new Set(listing.map((d) => d.name));
    listing.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of listing) {
      if (dirent.kind === "other") continue;
      if (stop()) {
        cut = true;
        return;
      }
      const isDir = dirent.kind === "folder";
      if (isDir && ALWAYS_SKIPPED.has(dirent.name)) continue;
      const rel = task.rel === "" ? dirent.name : `${task.rel}/${dirent.name}`;
      if (isExcluded(task.excludes, rel, names)) continue;
      if (options.respectGitIgnore && isIgnored(ignores, rel, isDir)) continue;
      const entry: IdeFileEntry = { abs: path.join(dir, dirent.name), kind: isDir ? "folder" : "file" };
      entries.push(entry);
      options.onEntry?.(entry);
      if (isDir) queue.push({ root: task.root, rel, ignores, excludes: task.excludes });
    }
  };

  const workers = Math.max(1, options.concurrency ?? 8);
  let active = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      while (active < workers && queue.length > 0 && !stop()) {
        const task = queue.shift() as DirTask;
        active++;
        void visit(task).finally(() => {
          active--;
          pump();
        });
      }
      if (active === 0 && (queue.length === 0 || stop())) resolve();
    };
    pump();
  });
  return { entries, complete: !cut && queue.length === 0 && !stop() };
}

export interface FileIndexDeps {
  fs?: WalkFs;
  roots(): string[];
  respectGitIgnore(): boolean;
  excludes(root: string): Record<string, unknown> | undefined;
  now?(): number;
  /** A complete list is reused for this long unless `invalidate()` is called. */
  ttlMs?: number;
  maxEntries?: number;
  /** Hard limit of one background walk. */
  walkBudgetMs?: number;
}

/**
 * Caches the workspace list. `get(deadline)` returns at the deadline at the latest; a walk that is still running
 * keeps going in the background, so the next keystroke sees more. While a refresh runs, the previous complete
 * list is served.
 */
export class FileIndex {
  private readonly fs: WalkFs;
  private readonly now: () => number;
  /** The last walk that finished, and whether it listed everything (a walk cut by its limits did not). */
  private complete: IdeFileEntry[] | undefined;
  private completeListsAll = false;
  private completeAt = 0;
  private partial: IdeFileEntry[] = [];
  private walking: Promise<void> | undefined;
  private generation = 0;
  private stale = true;

  constructor(private readonly deps: FileIndexDeps) {
    this.fs = deps.fs ?? nodeWalkFs;
    this.now = deps.now ?? Date.now;
  }

  /** Files were created or deleted, or a setting changed: the next `get` walks again. */
  invalidate(): void {
    this.stale = true;
    this.generation++;
  }

  async get(deadline: number): Promise<WorkspaceEntries> {
    const ttl = this.deps.ttlMs ?? 30_000;
    if (!this.walking && (this.stale || !this.complete || this.now() - this.completeAt > ttl)) this.start();
    const walking = this.walking;
    if (walking) {
      const wait = deadline - this.now();
      if (wait > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          walking,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, wait);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (this.complete) return { entries: this.complete, complete: this.completeListsAll };
    return { entries: [...this.partial], complete: false };
  }

  private start(): void {
    const generation = ++this.generation;
    this.stale = false;
    const partial: IdeFileEntry[] = [];
    this.partial = partial;
    const begin = this.now();
    this.walking = walkWorkspace(this.fs, {
      roots: this.deps.roots(),
      respectGitIgnore: this.deps.respectGitIgnore(),
      excludes: (root) => this.deps.excludes(root),
      maxEntries: this.deps.maxEntries ?? 50_000,
      stopAt: begin + (this.deps.walkBudgetMs ?? 10_000),
      now: this.now,
      onEntry: (entry) => partial.push(entry),
    })
      .then((result) => {
        if (generation !== this.generation) {
          // Invalidated while walking: keep the result only if there is nothing better, and walk again next time.
          if (!this.complete) {
            this.complete = result.entries;
            this.completeListsAll = false;
          }
          this.stale = true;
          return;
        }
        this.complete = result.entries;
        this.completeListsAll = result.complete;
        this.completeAt = this.now();
      })
      .catch(() => {
        this.stale = true;
      })
      .finally(() => {
        this.walking = undefined;
      });
  }
}
