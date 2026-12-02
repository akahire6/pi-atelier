// The session index behind the Sessions view (core.md §9.1). It reads Pi's session files only; it never writes
// one.
//
// - Project sessions: the files in Pi's folder for each workspace folder (or the flat custom directory), kept
//   when the header's cwd is that workspace folder. Sessions found there with another cwd (the folder name is
//   lossy) belong to other projects.
// - Other projects: every other folder, scanned only on demand (`loadOthers`).
// - Incremental: each file is cached by `(mtime, size)`; a grown file is read from where the last read stopped.
// - Watching: the project folders and the sessions root are watched; events are debounced into a refresh of the
//   project folders. Nothing happens until `start()`, and all work runs in the background.
// No `vscode` import.

import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Logger, Unsubscribe } from "../ports";
import { type FileCursor, isMissing, readAppended } from "./jsonlTail";
import { projectSessionDir, type SessionLocation, sameCwd } from "./sessionLocation";
import {
  accumulate,
  createAccumulator,
  type SessionSummary,
  type SummaryAccumulator,
  sessionTitle,
  summarize,
} from "./sessionSummary";
import { Debouncer, nodeWatch, type WatchFn, type WatchHandle } from "./watch";

export interface SessionIndexOptions {
  /** Where Pi keeps its sessions. Called on the first refresh and again after `relocate()`. */
  location(): Promise<SessionLocation>;
  /** Working directories of this window (the workspace folders, or the home folder when there is none). */
  projectCwds(): readonly string[];
  logger: Logger;
  watch?: WatchFn;
  /** Delay between a file system event and the refresh. */
  debounceMs?: number;
  /** While a watch target is missing, look for it again this often. 0 disables the timer. */
  retryWatchMs?: number;
  platform?: NodeJS.Platform;
}

export type IndexStatus = "idle" | "loading" | "ready";

interface CachedFile {
  dir: string;
  cursor: FileCursor;
  acc: SummaryAccumulator;
  summary: SessionSummary | undefined;
}

const SCAN_CONCURRENCY = 8;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function listJsonl(dir: string): Promise<string[] | undefined> {
  try {
    const names = await fs.readdir(dir);
    return names.filter((name) => name.endsWith(".jsonl")).map((name) => path.join(dir, name));
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

function byUpdatedDesc(a: SessionSummary, b: SessionSummary): number {
  return b.updated - a.updated || b.created - a.created || a.file.localeCompare(b.file);
}

export class SessionIndex {
  private readonly options: SessionIndexOptions;
  private readonly files = new Map<string, CachedFile>();
  private readonly listeners = new Set<() => void>();
  private readonly watchers = new Map<string, WatchHandle>();
  private readonly debouncer: Debouncer;
  private locationPromise: Promise<SessionLocation> | undefined;
  private current: SessionLocation | undefined;
  private wantOthers = false;
  private othersLoaded = false;
  private chain: Promise<void> = Promise.resolve();
  private queued: { promise: Promise<void>; others: boolean } | undefined;
  private retryTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private disposed = false;
  private _status: IndexStatus = "idle";

  constructor(options: SessionIndexOptions) {
    this.options = options;
    this.debouncer = new Debouncer(options.debounceMs ?? 300, () => void this.refresh());
  }

  get status(): IndexStatus {
    return this._status;
  }

  /** The location used by the last refresh. */
  get location(): SessionLocation | undefined {
    return this.current;
  }

  onDidChange(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts the first scan and the watchers in the background. Safe to call more than once. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    void this.refresh();
  }

  /** Starts the index when needed and resolves once the project folders have been read. */
  async loaded(): Promise<void> {
    this.start();
    if (this._status !== "ready") await this.refresh();
  }

  /** Sessions of this window's working directories, newest first. */
  projectSessions(): SessionSummary[] {
    return this.summaries()
      .filter((s) => this.isProject(s.cwd))
      .sort(byUpdatedDesc);
  }

  /** Sessions of other working directories, newest first; undefined until `loadOthers()` has finished. */
  otherSessions(): SessionSummary[] | undefined {
    if (!this.othersLoaded) return undefined;
    return this.summaries()
      .filter((s) => !this.isProject(s.cwd))
      .sort(byUpdatedDesc);
  }

  get othersReady(): boolean {
    return this.othersLoaded;
  }

  find(file: string): SessionSummary | undefined {
    return this.files.get(file)?.summary;
  }

  /** How the Sessions view calls a session read so far (its name, else its first message); undefined: unknown. */
  titleOf(sessionId: string): string | undefined {
    for (const cached of this.files.values()) {
      if (cached.summary?.id === sessionId) return sessionTitle(cached.summary);
    }
    return undefined;
  }

  /**
   * Ids of the sessions in the session folder of a project working directory, read again from the disk (for the
   * checkpoint garbage collection: records of other sessions are dropped). Undefined whenever that cannot be told
   * for sure: `cwd` is not a project folder, the folder is missing or unreadable, or one of its files could not be
   * read. Sessions of another working directory in the same folder are included (keeping their records is harmless).
   */
  async liveSessionIds(cwd: string): Promise<ReadonlySet<string> | undefined> {
    if (this.disposed || !this.isProject(cwd)) return undefined;
    this.start();
    await this.refresh();
    const location = this.current;
    if (!location || this.disposed) return undefined;
    const dir = projectSessionDir(location, cwd);
    let files: string[] | undefined;
    try {
      files = await listJsonl(dir);
    } catch (err) {
      this.options.logger.debug(`could not list ${dir}: ${errorMessage(err)}`);
      return undefined;
    }
    if (files === undefined || files.length === 0) return undefined;
    const ids = new Set<string>();
    for (const file of files) {
      const cached = this.files.get(file);
      if (cached?.acc.notSession) continue;
      if (!cached?.summary) return undefined;
      ids.add(cached.summary.id);
    }
    return ids;
  }

  /** Scans the other projects' folders (once; later refreshes keep them up to date). */
  loadOthers(): Promise<void> {
    this.wantOthers = true;
    if (this.othersLoaded) return this.chain;
    return this.refresh({ others: true });
  }

  /**
   * Re-reads the project folders (and the other projects when they were loaded and `others` is true).
   * Refreshes run one at a time; calls made while one is waiting share it.
   */
  refresh(options: { others?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const others = Boolean(options.others);
    if (this.queued) {
      this.queued.others ||= others;
      return this.queued.promise;
    }
    const entry = { promise: Promise.resolve(), others };
    entry.promise = this.chain.then(async () => {
      if (this.queued === entry) this.queued = undefined;
      await this.run(entry.others);
    });
    this.queued = entry;
    this.chain = entry.promise.catch(() => {});
    return entry.promise;
  }

  /** Re-reads one file now (after a rename, or when a chat wrote to it). */
  async refreshFile(file: string): Promise<void> {
    const cached = this.files.get(file);
    const dir = cached?.dir ?? path.dirname(file);
    const changed = await this.scanFile(file, dir);
    if (changed) this.emit();
  }

  /** The location settings changed: resolve the location again and rescan everything. */
  relocate(): Promise<void> {
    this.locationPromise = undefined;
    return this.refresh({ others: true });
  }

  dispose(): void {
    this.disposed = true;
    this.debouncer.dispose();
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = undefined;
    for (const handle of this.watchers.values()) handle.close();
    this.watchers.clear();
    this.listeners.clear();
  }

  // --- internals -------------------------------------------------------------------------------

  private summaries(): SessionSummary[] {
    const out: SessionSummary[] = [];
    for (const cached of this.files.values()) if (cached.summary) out.push(cached.summary);
    return out;
  }

  private isProject(cwd: string): boolean {
    return this.options.projectCwds().some((project) => sameCwd(project, cwd, this.options.platform));
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (err) {
        this.options.logger.error(`session index listener failed: ${errorMessage(err)}`);
      }
    }
  }

  private async resolveLocation(): Promise<SessionLocation> {
    this.locationPromise ??= this.options.location();
    const location = await this.locationPromise;
    if (this.current && JSON.stringify(this.current) !== JSON.stringify(location)) {
      // Another place: forget everything read from the old one.
      this.files.clear();
      this.othersLoaded = false;
    }
    this.current = location;
    return location;
  }

  private projectDirs(location: SessionLocation): string[] {
    return [...new Set(this.options.projectCwds().map((cwd) => projectSessionDir(location, cwd)))];
  }

  private async run(others: boolean): Promise<void> {
    if (this.disposed) return;
    if (this._status === "idle") this._status = "loading";
    let changed = false;
    try {
      const location = await this.resolveLocation();
      const projectDirs = this.projectDirs(location);
      for (const dir of projectDirs) changed = (await this.scanDir(dir)) || changed;
      if (location.kind === "flat") {
        // Everything is in the one directory that was just read.
        if (!this.othersLoaded && this.wantOthers) {
          this.othersLoaded = true;
          changed = true;
        }
      } else if (this.wantOthers && (others || !this.othersLoaded)) {
        changed = (await this.scanOthers(location.root, projectDirs)) || changed;
        if (!this.othersLoaded) {
          this.othersLoaded = true;
          changed = true;
        }
      }
      if (!this.disposed) this.updateWatchers(location, projectDirs);
    } catch (err) {
      this.options.logger.warn(`reading the session folders failed: ${errorMessage(err)}`);
    }
    if (this._status !== "ready") {
      this._status = "ready";
      changed = true;
    }
    if (changed && !this.disposed) this.emit();
  }

  /** Reads every session file of `dir`. Returns true when the index changed. */
  private async scanDir(dir: string): Promise<boolean> {
    const files = (await listJsonl(dir)) ?? [];
    let changed = this.forgetMissing(dir, new Set(files));
    await mapLimit(files, SCAN_CONCURRENCY, async (file) => {
      if (await this.scanFile(file, dir)) changed = true;
    });
    return changed;
  }

  private async scanOthers(root: string, projectDirs: readonly string[]): Promise<boolean> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
    const skip = new Set(projectDirs);
    const dirs = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.join(root, entry.name))
      .filter((dir) => !skip.has(dir));
    let changed = false;
    const known = new Set(dirs);
    for (const [file, cached] of this.files) {
      if (!known.has(cached.dir) && !skip.has(cached.dir)) {
        this.files.delete(file);
        changed = true;
      }
    }
    for (const dir of dirs) changed = (await this.scanDir(dir)) || changed;
    return changed;
  }

  /** Drops cached files of `dir` that are gone. */
  private forgetMissing(dir: string, present: ReadonlySet<string>): boolean {
    let changed = false;
    for (const [file, cached] of this.files) {
      if (cached.dir === dir && !present.has(file)) {
        this.files.delete(file);
        changed = true;
      }
    }
    return changed;
  }

  /** Reads one file incrementally. Returns true when its summary changed. */
  private async scanFile(file: string, dir: string): Promise<boolean> {
    const cached = this.files.get(file);
    let acc: SummaryAccumulator = cached ? { ...cached.acc } : createAccumulator();
    let outcome: Awaited<ReturnType<typeof readAppended>>;
    try {
      outcome = await readAppended(file, cached?.cursor, {
        onReset: () => {
          acc = createAccumulator();
        },
        onRecord: (record) => accumulate(acc, record),
      });
    } catch (err) {
      this.options.logger.debug(`could not read ${file}: ${errorMessage(err)}`);
      return false;
    }
    if (!outcome) {
      if (!cached) return false;
      this.files.delete(file);
      return true;
    }
    if (outcome.unchanged && cached) return false;
    const summary = summarize(file, acc, outcome.cursor.mtimeMs);
    this.files.set(file, { dir, cursor: outcome.cursor, acc, summary });
    return JSON.stringify(summary) !== JSON.stringify(cached?.summary);
  }

  private updateWatchers(location: SessionLocation, projectDirs: readonly string[]): void {
    const watch = this.options.watch ?? nodeWatch;
    const targets = new Set<string>(location.kind === "flat" ? [location.dir] : [location.root, ...projectDirs]);
    for (const [target, handle] of this.watchers) {
      if (!targets.has(target) || handle.closed) {
        handle.close();
        this.watchers.delete(target);
      }
    }
    let missing = false;
    for (const target of targets) {
      if (this.watchers.has(target)) continue;
      const handle = watch(target, () => this.debouncer.trigger());
      if (handle) this.watchers.set(target, handle);
      else missing = true;
    }
    const retryMs = this.options.retryWatchMs ?? 30_000;
    if (missing && retryMs > 0 && !this.retryTimer) {
      this.retryTimer = setInterval(() => void this.refresh(), retryMs);
      (this.retryTimer as { unref?: () => void }).unref?.();
    } else if (!missing && this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = undefined;
    }
  }
}
