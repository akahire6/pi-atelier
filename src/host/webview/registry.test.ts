import { emptySnapshot } from "@shared/protocol/viewmodel";
import { beforeEach, describe, expect, it } from "vitest";
import type { ChatSessionFactory, ChatSessionOptions, KeyValueStore } from "../ports";
import { ChatRegistry, REGISTRY_STORE_KEYS, SIDEBAR_SLOT } from "./registry";
import { FakeSession, flush, memoryLogger } from "./testing";

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, structuredClone(value));
  }
}

class FakeFactory implements ChatSessionFactory {
  readonly created: FakeSession[] = [];
  private next = 1;
  create(options: ChatSessionOptions): FakeSession {
    const session = new FakeSession(options, options.key ?? `chat-${this.next++}`);
    this.created.push(session);
    return session;
  }
}

/** Makes a session report a Pi session with a file. */
function withFile(session: FakeSession, file: string | undefined): void {
  session.current = {
    ...emptySnapshot(session.key),
    session: { id: "s", cwd: session.cwd, leafId: null, ...(file ? { file } : {}) },
  };
  session.invalidate();
}

let store: MemoryStore;
let factory: FakeFactory;
let clock: number;

function makeRegistry(): ChatRegistry {
  return new ChatRegistry({ factory, store, logger: memoryLogger(), now: () => clock });
}

beforeEach(() => {
  store = new MemoryStore();
  factory = new FakeFactory();
  clock = 1_000;
});

describe("slots", () => {
  it("creates one chat per slot and returns the same one while it lives", () => {
    const registry = makeRegistry();
    const a = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" });
    expect(registry.acquire(SIDEBAR_SLOT, { cwd: "/other" })).toBe(a);
    const b = registry.acquire("panel:1", { cwd: "/w" });
    expect(b).not.toBe(a);
    expect(registry.get("panel:1")).toBe(b);
    expect(registry.slotOf(a)).toBe(SIDEBAR_SLOT);
    expect(registry.slots().sort()).toEqual(["panel:1", SIDEBAR_SLOT]);
    expect(registry.sessions()).toEqual([a, b]);
    expect(factory.created.map((s) => s.options)).toEqual([{ cwd: "/w" }, { cwd: "/w" }]);
  });

  it("disposes a tab's chat when the tab closes", async () => {
    const registry = makeRegistry();
    const chat = registry.acquire("panel:1", { cwd: "/w" }) as FakeSession;
    await registry.release("panel:1");
    expect(chat.disposed).toBe(true);
    expect(chat.listenerCount).toBe(0);
    expect(registry.get("panel:1")).toBeUndefined();
  });

  it("replaces the chat of a slot with a new one in the same folder", async () => {
    const registry = makeRegistry();
    const old = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" }) as FakeSession;
    const fresh = registry.replace(SIDEBAR_SLOT, "/w");
    await flush();
    expect(old.disposed).toBe(true);
    expect(fresh).not.toBe(old);
    expect(registry.get(SIDEBAR_SLOT)).toBe(fresh);
    expect(store.get(REGISTRY_STORE_KEYS.sidebar)).toBe(fresh.key);
  });

  it("notifies listeners about changes and activity", () => {
    const registry = makeRegistry();
    const seen: string[] = [];
    registry.onDidChange((slot) => seen.push(slot));
    const chat = registry.acquire("panel:1", { cwd: "/w" }) as FakeSession;
    chat.emit({ from: 0, to: 1, deltas: [] });
    expect(seen).toEqual(["panel:1", "panel:1"]);
  });
});

describe("restore after a window reload", () => {
  it("the sidebar comes back with its chat key and session file", async () => {
    const first = makeRegistry();
    const chat = first.acquire(SIDEBAR_SLOT, { cwd: "/w" }) as FakeSession;
    withFile(chat, "/sessions/a.jsonl");
    chat.rename("auth refactor");
    await first.disposeAll();
    expect(chat.disposed).toBe(true);

    const second = makeRegistry();
    const restored = second.acquire(SIDEBAR_SLOT, { cwd: "/elsewhere" }) as FakeSession;
    expect(restored.options).toEqual({ cwd: "/w", key: chat.key, sessionFile: "/sessions/a.jsonl" });
  });

  it("a tab comes back by the key its webview reports, even if VS Code disposed it during shutdown", async () => {
    const first = makeRegistry();
    const chat = first.acquire("panel:1", { cwd: "/w" }) as FakeSession;
    withFile(chat, "/sessions/b.jsonl");
    // Panels may be disposed before deactivate runs: the record moves to "recently closed".
    await first.release("panel:1");
    await first.disposeAll();

    const second = makeRegistry();
    const restored = second.acquire("panel:7", { cwd: "/w", restoreKey: chat.key }) as FakeSession;
    expect(restored.options).toEqual({ cwd: "/w", key: chat.key, sessionFile: "/sessions/b.jsonl" });
    expect(second.record(chat.key)?.sessionFile).toBe("/sessions/b.jsonl");
  });

  it("an unknown key, or a key that is already open elsewhere, starts a new chat", () => {
    const registry = makeRegistry();
    const sidebar = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" });
    const unknown = registry.acquire("panel:1", { cwd: "/w", restoreKey: "nope" }) as FakeSession;
    const duplicate = registry.acquire("panel:2", { cwd: "/w", restoreKey: sidebar.key }) as FakeSession;
    expect(unknown.options).toEqual({ cwd: "/w" });
    expect(duplicate.options).toEqual({ cwd: "/w" });
    expect(duplicate.key).not.toBe(sidebar.key);
  });

  it("keeps the known file while the snapshot has no session yet, and forgets it for a new unwritten session", () => {
    const registry = makeRegistry();
    const chat = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" }) as FakeSession;
    withFile(chat, "/sessions/c.jsonl");
    chat.current = emptySnapshot(chat.key); // session: null — not known (for example while loading)
    chat.invalidate();
    expect(registry.record(chat.key)?.sessionFile).toBe("/sessions/c.jsonl");
    withFile(chat, undefined); // `/new` inside the chat: Pi has not written the new file yet
    expect(registry.record(chat.key)?.sessionFile).toBeUndefined();
  });

  it("ignores corrupt stored data", () => {
    store.data.set(REGISTRY_STORE_KEYS.records, { a: { key: 1 }, b: "x", c: { key: "c", cwd: "/w", updatedAt: "no" } });
    store.data.set(REGISTRY_STORE_KEYS.closed, "nope");
    store.data.set(REGISTRY_STORE_KEYS.sidebar, 42);
    const registry = makeRegistry();
    expect(registry.record("c")).toEqual({ key: "c", cwd: "/w", updatedAt: 0 });
    const chat = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" }) as FakeSession;
    expect(chat.options).toEqual({ cwd: "/w" });
  });
});

describe("closing", () => {
  it("a closed tab's chat is remembered as recently closed, not as open", async () => {
    const registry = makeRegistry();
    const chat = registry.acquire("panel:1", { cwd: "/w" });
    await registry.release("panel:1");
    const records = store.get<Record<string, unknown>>(REGISTRY_STORE_KEYS.records) ?? {};
    const closed = store.get<{ key: string }[]>(REGISTRY_STORE_KEYS.closed) ?? [];
    expect(Object.keys(records)).not.toContain(chat.key);
    expect(closed.map((record) => record.key)).toEqual([chat.key]);
  });

  it("disposeAll keeps every open chat's record", async () => {
    const registry = makeRegistry();
    const a = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" });
    const b = registry.acquire("panel:1", { cwd: "/w" });
    await registry.disposeAll();
    // Late panel disposal during shutdown does not forget it either.
    await registry.release("panel:1");
    const records = store.get<Record<string, unknown>>(REGISTRY_STORE_KEYS.records) ?? {};
    expect(Object.keys(records).sort()).toEqual([a.key, b.key].sort());
  });

  it("prunes old records beyond the limit but never live ones", async () => {
    const registry = new ChatRegistry({ factory, store, logger: memoryLogger(), now: () => clock, maxRecords: 2 });
    for (let i = 1; i <= 4; i++) {
      clock += 1;
      registry.acquire(`panel:${i}`, { cwd: "/w" });
    }
    await registry.disposeAll();
    const second = new ChatRegistry({ factory, store, logger: memoryLogger(), now: () => clock, maxRecords: 2 });
    const live = second.acquire("panel:9", { cwd: "/w" });
    await second.persist();
    const records = store.get<Record<string, { updatedAt: number }>>(REGISTRY_STORE_KEYS.records) ?? {};
    expect(Object.keys(records)).toHaveLength(2);
    expect(Object.keys(records)).toContain(live.key);
  });
});

describe("incognito chats (core.md §9.6)", () => {
  it("are never written to the store, never remembered as closed, and never restored", async () => {
    const registry = makeRegistry();
    const normal = registry.acquire("panel:1", { cwd: "/w" });
    const secret = registry.acquire("panel:2", { cwd: "/w", incognito: true });
    expect(secret.incognito).toBe(true);
    expect(factory.created[1]?.options).toEqual({ cwd: "/w", incognito: true });
    expect(registry.sessions()).toContain(secret);
    expect(registry.slotOf(secret)).toBe("panel:2");

    // Activity, a title (the first prompt) and a file never reach the record store.
    (secret as FakeSession).rename("my private question");
    withFile(secret as FakeSession, undefined);
    await registry.persist();
    await flush();
    const saved = JSON.stringify([...store.data.values()]);
    expect(saved).not.toContain(secret.key);
    expect(saved).not.toContain("my private question");
    expect(registry.record(secret.key)).toBeUndefined();

    await registry.release("panel:2");
    await flush();
    expect((secret as FakeSession).disposed).toBe(true);
    expect(JSON.stringify(store.data.get(REGISTRY_STORE_KEYS.closed) ?? [])).not.toContain(secret.key);
    expect(registry.record(normal.key)).toBeDefined();

    // A tab that names the incognito chat's key after a reload gets a new, ordinary chat.
    const reopened = makeRegistry().acquire("panel:9", { cwd: "/w", restoreKey: secret.key });
    expect(reopened.key).not.toBe(secret.key);
    expect(reopened.incognito).toBe(false);
  });

  it("are not kept when the window closes", async () => {
    const registry = makeRegistry();
    const secret = registry.acquire("panel:1", { cwd: "/w", incognito: true });
    await registry.disposeAll();
    expect((secret as FakeSession).disposed).toBe(true);
    expect(JSON.stringify([...store.data.values()])).not.toContain(secret.key);
  });

  it("cannot live in the side bar", () => {
    const registry = makeRegistry();
    expect(() => registry.acquire(SIDEBAR_SLOT, { cwd: "/w", incognito: true })).toThrow(/side bar/);
  });
});
