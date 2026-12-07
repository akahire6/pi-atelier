// State of the Session tree view: which chat is focused, its session file (read incrementally and watched), the
// filter, and the shaped tree. The TreeDataProvider in treeView.ts only renders `state`. No `vscode` import.

import type { EntryId } from "@shared/protocol/common";
import type { ChatSession, KeyValueStore, Logger, Unsubscribe } from "../ports";
import { isTreeFilter, SessionTreeFile, type ShapedTree, shapeTree, type TreeFilter } from "./sessionTree";
import { Debouncer, nodeWatch, type WatchFn, type WatchHandle } from "./watch";

/** The focused chat as the tree needs it. */
export interface FocusedChat {
  session: ChatSession;
  /** Its session file, once Pi has written one. */
  file: string | undefined;
  /** The chat's current leaf; undefined when the chat has not loaded its session yet (the file's last entry is used). */
  leafId: EntryId | null | undefined;
}

export type TreeState =
  | { kind: "noChat" }
  /** The focused chat has no session file yet (Pi writes it after the first reply). */
  | { kind: "noFile" }
  /** The focused chat is incognito: Pi keeps its session in memory only, so there is no file to show. */
  | { kind: "incognito" }
  | { kind: "loading"; file: string }
  | { kind: "missing"; file: string }
  | { kind: "ready"; file: string; tree: ShapedTree };

export const TREE_FILTER_KEY = "sessionTree.filter";

export interface TreeControllerOptions {
  focused(): FocusedChat | undefined;
  /** Remembers the filter (workspace state). */
  store: KeyValueStore;
  homeDir: string;
  logger: Logger;
  watch?: WatchFn;
  debounceMs?: number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SessionTreeController {
  private readonly options: TreeControllerOptions;
  private readonly listeners = new Set<() => void>();
  private readonly debouncer: Debouncer;
  private _state: TreeState = { kind: "noChat" };
  private _filter: TreeFilter;
  private chatKey: string | undefined;
  private source: SessionTreeFile | undefined;
  private watcher: WatchHandle | undefined;
  private leafId: EntryId | null | undefined;
  private loading: Promise<void> | undefined;
  private reloadAgain = false;
  private lastWatchAttempt = 0;
  private disposed = false;

  constructor(options: TreeControllerOptions) {
    this.options = options;
    const stored = options.store.get<unknown>(TREE_FILTER_KEY);
    this._filter = isTreeFilter(stored) ? stored : "default";
    this.debouncer = new Debouncer(options.debounceMs ?? 150, () => void this.reload());
  }

  get state(): TreeState {
    return this._state;
  }

  get filter(): TreeFilter {
    return this._filter;
  }

  /** The focused chat's session, while it has one. */
  get session(): ChatSession | undefined {
    return this.options.focused()?.session;
  }

  onDidChange(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Looks at the focused chat again. Cheap when nothing changed (it runs on every chat update): it only compares
   * the chat, its file and its leaf.
   */
  sync(): void {
    if (this.disposed) return;
    const focused = this.options.focused();
    const key = focused?.session.key;
    const file = focused?.file;
    if (!focused) {
      if (this.chatKey === undefined && this._state.kind === "noChat") return;
      this.chatKey = undefined;
      this.detach();
      this.set({ kind: "noChat" });
      return;
    }
    if (key !== this.chatKey || file !== this.source?.file) {
      this.chatKey = key;
      this.leafId = focused.leafId;
      this.detach();
      if (!file) {
        this.set({ kind: focused.session.incognito ? "incognito" : "noFile" });
        return;
      }
      this.source = new SessionTreeFile(file, this.options.homeDir);
      this.set({ kind: "loading", file });
      this.watchFile(file);
      void this.reload();
      return;
    }
    if (!file) return;
    if ((!this.watcher || this.watcher.closed) && Date.now() - this.lastWatchAttempt > 2_000) this.watchFile(file);
    if (focused.leafId !== this.leafId) {
      this.leafId = focused.leafId;
      this.reshape();
    }
  }

  setFilter(filter: TreeFilter): void {
    if (filter === this._filter) return;
    this._filter = filter;
    void this.options.store.set(TREE_FILTER_KEY, filter);
    this.reshape();
  }

  /** Reads what was appended to the file and reshapes. Calls made meanwhile are folded into one more read. */
  reload(): Promise<void> {
    if (this.loading) {
      this.reloadAgain = true;
      return this.loading;
    }
    const run = async () => {
      do {
        this.reloadAgain = false;
        const source = this.source;
        if (!source || this.disposed) return;
        let changed: boolean | undefined;
        try {
          changed = await source.update();
        } catch (err) {
          this.options.logger.warn(`could not read the session file ${source.file}: ${errorMessage(err)}`);
          changed = false;
        }
        if (source !== this.source || this.disposed) continue;
        if (changed === undefined) this.set({ kind: "missing", file: source.file });
        else if (changed || this._state.kind !== "ready") this.reshape(true);
        if (this.watcher?.closed) this.watchFile(source.file);
      } while (this.reloadAgain);
    };
    this.loading = run().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  dispose(): void {
    this.disposed = true;
    this.debouncer.dispose();
    this.detach();
    this.listeners.clear();
  }

  // --- internals -------------------------------------------------------------------------------

  /** Shapes the tree again. Without `afterRead`, nothing happens until the file has been read. */
  private reshape(afterRead = false): void {
    const source = this.source;
    if (!source) return;
    if (!afterRead && (this._state.kind === "loading" || this._state.kind === "missing")) return;
    const tree = shapeTree(source.model, { filter: this._filter, leafId: this.leafId ?? null });
    this.set({ kind: "ready", file: source.file, tree });
  }

  private watchFile(file: string): void {
    this.lastWatchAttempt = Date.now();
    this.watcher?.close();
    this.watcher = (this.options.watch ?? nodeWatch)(file, () => this.debouncer.trigger());
  }

  private detach(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.source = undefined;
  }

  private set(state: TreeState): void {
    this._state = state;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (err) {
        this.options.logger.error(`session tree listener failed: ${errorMessage(err)}`);
      }
    }
  }
}
