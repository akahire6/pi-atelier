// Which chat belongs to which view or tab. Pure: sessions come from the injected factory and the records
// are kept in a KeyValueStore (workspace state), so this runs under Vitest.
//
// A slot is a place that shows one chat: `sidebar` (the chat view, whichever side bar it is in) or
// `panel:<id>` (an editor tab). Each live chat has a record { key, cwd, sessionFile, title } so that it can
// be restored after a window reload: the sidebar remembers its chat key; a restored tab names its key in the
// webview's `ready` message.
//
// Closing a tab disposes its chat and moves the record to a short "recently closed" list instead of deleting
// it, because VS Code may dispose panels while the window is shutting down too; a restore looks there as well.
//
// An incognito chat (core.md §9.6) has no record at all: nothing about it is stored, and it is never restored.

import type { ChatSession, ChatSessionFactory, KeyValueStore, Logger, Unsubscribe } from "../ports";

export const SIDEBAR_SLOT = "sidebar";

export interface ChatRecord {
  key: string;
  cwd: string;
  sessionFile?: string;
  title?: string;
  /** Milliseconds since the epoch. */
  updatedAt: number;
}

/** Keys in the store. */
export const REGISTRY_STORE_KEYS = {
  records: "chats.records",
  closed: "chats.closed",
  sidebar: "chats.sidebar",
} as const;

export interface ChatRegistryOptions {
  factory: ChatSessionFactory;
  store: KeyValueStore;
  logger: Logger;
  now?(): number;
  /** Records kept for chats that are not live (oldest dropped first). */
  maxRecords?: number;
  maxClosed?: number;
}

interface LiveChat {
  slot: string;
  session: ChatSession;
  subs: Unsubscribe[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(value: unknown): ChatRecord | undefined {
  if (!isRecord(value) || typeof value.key !== "string" || typeof value.cwd !== "string") return undefined;
  if (value.key.length === 0 || value.cwd.length === 0) return undefined;
  return {
    key: value.key,
    cwd: value.cwd,
    ...(typeof value.sessionFile === "string" && value.sessionFile ? { sessionFile: value.sessionFile } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ChatRegistry {
  private readonly options: ChatRegistryOptions;
  private readonly live = new Map<string, LiveChat>();
  private readonly listeners = new Set<(slot: string) => void>();
  private records = new Map<string, ChatRecord>();
  private closed: ChatRecord[] = [];
  private sidebarKey: string | undefined;
  private shuttingDown = false;

  constructor(options: ChatRegistryOptions) {
    this.options = options;
    const storedRecords = options.store.get<unknown>(REGISTRY_STORE_KEYS.records);
    if (isRecord(storedRecords)) {
      for (const value of Object.values(storedRecords)) {
        const record = parseRecord(value);
        if (record) this.records.set(record.key, record);
      }
    }
    const storedClosed = options.store.get<unknown>(REGISTRY_STORE_KEYS.closed);
    if (Array.isArray(storedClosed)) {
      this.closed = storedClosed.map(parseRecord).filter((record): record is ChatRecord => record !== undefined);
    }
    const sidebar = options.store.get<unknown>(REGISTRY_STORE_KEYS.sidebar);
    this.sidebarKey = typeof sidebar === "string" && sidebar ? sidebar : undefined;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get(slot: string): ChatSession | undefined {
    return this.live.get(slot)?.session;
  }

  slotOf(session: ChatSession): string | undefined {
    for (const live of this.live.values()) if (live.session === session) return live.slot;
    return undefined;
  }

  slots(): string[] {
    return [...this.live.keys()];
  }

  /** Every live chat. */
  sessions(): ChatSession[] {
    return [...this.live.values()].map((live) => live.session);
  }

  /** A remembered chat (live or not), for diagnostics and tests. */
  record(key: string): ChatRecord | undefined {
    return this.records.get(key) ?? this.closed.find((record) => record.key === key);
  }

  /** Fires with the slot whenever its chat is created, replaced, released, or reports activity. */
  onDidChange(listener: (slot: string) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The chat shown in `slot`. When the slot is empty a chat is created: it resumes `restoreKey` (or, for the
   * sidebar, the sidebar's last chat) when that chat is remembered and not open elsewhere; otherwise it is new
   * (resuming `sessionFile` when one is given). `incognito` makes a new incognito chat (an editor tab only).
   */
  acquire(
    slot: string,
    request: { cwd: string; restoreKey?: string; sessionFile?: string; incognito?: boolean },
  ): ChatSession {
    const existing = this.live.get(slot);
    if (existing) return existing.session;
    if (request.incognito) {
      if (slot === SIDEBAR_SLOT) throw new Error("the side bar chat cannot be incognito");
      const session = this.options.factory.create({ cwd: request.cwd, incognito: true });
      this.attach(slot, session, undefined);
      return session;
    }
    const key = request.restoreKey ?? (slot === SIDEBAR_SLOT ? this.sidebarKey : undefined);
    const record = key !== undefined && !this.isLive(key) ? this.record(key) : undefined;
    let session: ChatSession;
    if (record) {
      this.options.logger.info(
        `restoring chat ${record.key} in ${slot}${record.sessionFile ? "" : " (no session file)"}`,
      );
      session = this.options.factory.create({
        cwd: record.cwd,
        key: record.key,
        ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      });
    } else {
      session = this.createChat(request.cwd, request.sessionFile);
    }
    this.attach(slot, session, record ?? this.seed(session, request.sessionFile));
    return session;
  }

  /**
   * Starts a new chat in `slot` (resuming `options.sessionFile` when given). The previous one is disposed (not
   * awaited) and remembered as recently closed.
   */
  replace(slot: string, cwd: string, options: { sessionFile?: string } = {}): ChatSession {
    const old = this.live.get(slot);
    if (old) void this.detach(old, true);
    const session = this.createChat(cwd, options.sessionFile);
    this.attach(slot, session, this.seed(session, options.sessionFile));
    return session;
  }

  /** The slot's view or tab is gone for good: dispose its chat. */
  async release(slot: string): Promise<void> {
    const live = this.live.get(slot);
    if (!live) return;
    await this.detach(live, !this.shuttingDown);
  }

  /** Re-reads every live chat's session file and title and writes the records. */
  async persist(): Promise<void> {
    for (const live of this.live.values()) this.refresh(live);
    await this.save();
  }

  /** The window is closing: stop every chat but keep the records so that the chats come back. */
  async disposeAll(): Promise<void> {
    this.shuttingDown = true;
    const all = [...this.live.values()];
    for (const live of all) this.refresh(live);
    const saving = this.save();
    this.live.clear();
    const disposals = all.map((live) => {
      for (const off of live.subs) off();
      return live.session.dispose().catch((err: unknown) => {
        this.options.logger.warn(`disposing chat ${live.session.key} failed: ${errorMessage(err)}`);
      });
    });
    await Promise.all([saving, ...disposals]);
  }

  // --- internals -------------------------------------------------------------------------------

  private isLive(key: string): boolean {
    for (const live of this.live.values()) if (live.session.key === key) return true;
    return false;
  }

  private createChat(cwd: string, sessionFile: string | undefined): ChatSession {
    return this.options.factory.create({ cwd, ...(sessionFile ? { sessionFile } : {}) });
  }

  /** The record of a chat opened on a session file knows the file before the chat has loaded it. */
  private seed(session: ChatSession, sessionFile: string | undefined): ChatRecord | undefined {
    if (!sessionFile) return undefined;
    return { key: session.key, cwd: session.cwd, sessionFile, updatedAt: this.now() };
  }

  private attach(slot: string, session: ChatSession, restored: ChatRecord | undefined): void {
    const live: LiveChat = { slot, session, subs: [] };
    const touch = () => this.touch(live);
    live.subs = [session.onBatch(touch), session.onSnapshotInvalidated(touch), session.onTitleChanged(touch)];
    this.live.set(slot, live);
    if (session.incognito) {
      // No record: its title (the first prompt) and its existence stay out of the workspace state.
      this.emit(slot);
      return;
    }
    this.closed = this.closed.filter((record) => record.key !== session.key);
    this.records.set(session.key, {
      key: session.key,
      cwd: session.cwd,
      ...(restored?.sessionFile ? { sessionFile: restored.sessionFile } : {}),
      ...(restored?.title !== undefined ? { title: restored.title } : {}),
      updatedAt: this.now(),
    });
    if (slot === SIDEBAR_SLOT) this.sidebarKey = session.key;
    this.refresh(live);
    void this.save();
    this.emit(slot);
  }

  private async detach(live: LiveChat, forget: boolean): Promise<void> {
    this.refresh(live);
    for (const off of live.subs) off();
    live.subs = [];
    if (this.live.get(live.slot) === live) this.live.delete(live.slot);
    const key = live.session.key;
    const record = this.records.get(key);
    if (forget && record) {
      this.records.delete(key);
      this.closed = [record, ...this.closed.filter((other) => other.key !== key)];
      if (live.slot === SIDEBAR_SLOT && this.sidebarKey === key) this.sidebarKey = undefined;
    }
    void this.save();
    this.emit(live.slot);
    try {
      await live.session.dispose();
    } catch (err) {
      this.options.logger.warn(`disposing chat ${key} failed: ${errorMessage(err)}`);
    }
  }

  private touch(live: LiveChat): void {
    if (this.live.get(live.slot) !== live) return;
    if (this.refresh(live)) void this.save();
    this.emit(live.slot);
  }

  /** Copies the session file and title of a live chat into its record. Returns true when something changed. */
  private refresh(live: LiveChat): boolean {
    const record = this.records.get(live.session.key);
    if (!record) return false;
    let file = record.sessionFile;
    try {
      const current = live.session.snapshot().session;
      // null means "not known yet" (for example a restored chat that has not loaded): keep what we have.
      // A known session without a file is a new session that Pi has not written yet.
      if (current) file = current.file || undefined;
    } catch (err) {
      this.options.logger.debug(`could not read the snapshot of ${live.session.key}: ${errorMessage(err)}`);
    }
    let title: string | undefined;
    try {
      title = live.session.title;
    } catch {
      title = record.title;
    }
    if (file === record.sessionFile && title === record.title) return false;
    const next: ChatRecord = {
      key: record.key,
      cwd: record.cwd,
      ...(file ? { sessionFile: file } : {}),
      ...(title !== undefined ? { title } : {}),
      updatedAt: this.now(),
    };
    this.records.set(record.key, next);
    return true;
  }

  private emit(slot: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(slot);
      } catch (err) {
        this.options.logger.error(`chat registry listener failed: ${errorMessage(err)}`);
      }
    }
  }

  private prune(): void {
    const maxRecords = this.options.maxRecords ?? 50;
    const keep = new Set<string>([...this.live.values()].map((live) => live.session.key));
    if (this.sidebarKey) keep.add(this.sidebarKey);
    const others = [...this.records.values()]
      .filter((record) => !keep.has(record.key))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const record of others.slice(Math.max(0, maxRecords - keep.size))) this.records.delete(record.key);
    this.closed = this.closed.slice(0, this.options.maxClosed ?? 20);
  }

  private async save(): Promise<void> {
    this.prune();
    const { store } = this.options;
    try {
      await Promise.all([
        store.set(REGISTRY_STORE_KEYS.records, Object.fromEntries(this.records)),
        store.set(REGISTRY_STORE_KEYS.closed, this.closed),
        store.set(REGISTRY_STORE_KEYS.sidebar, this.sidebarKey),
      ]);
    } catch (err) {
      this.options.logger.warn(`could not save the chat records: ${errorMessage(err)}`);
    }
  }
}
