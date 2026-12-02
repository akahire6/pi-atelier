// The registry additions the Sessions view relies on: a chat can be created on a given session file, and its
// record knows that file before the chat has loaded it (so the views can tell it is open).

import { describe, expect, it } from "vitest";
import type { ChatSessionFactory, ChatSessionOptions, KeyValueStore } from "../ports";
import { ChatRegistry, SIDEBAR_SLOT } from "../webview/registry";
import { FakeSession, flush, memoryLogger } from "../webview/testing";
import { findChatFor, listOpenChats } from "./sessionActions";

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

describe("opening a session file in a chat", () => {
  it("creates a tab's chat on the file and records it", () => {
    const factory = new FakeFactory();
    const registry = new ChatRegistry({ factory, store: new MemoryStore(), logger: memoryLogger() });
    const chat = registry.acquire("panel:1", { cwd: "/w", sessionFile: "/s/a.jsonl" });
    expect(factory.created[0]?.options).toEqual({ cwd: "/w", sessionFile: "/s/a.jsonl" });
    expect(registry.record(chat.key)?.sessionFile).toBe("/s/a.jsonl");
    expect(findChatFor(registry, "/s/a.jsonl")).toBe(chat);
    expect(listOpenChats(registry)).toEqual([{ key: chat.key, file: "/s/a.jsonl", busy: false }]);
  });

  it("replaces the sidebar chat with one on the file", async () => {
    const factory = new FakeFactory();
    const registry = new ChatRegistry({ factory, store: new MemoryStore(), logger: memoryLogger() });
    const old = registry.acquire(SIDEBAR_SLOT, { cwd: "/w" }) as FakeSession;
    const fresh = registry.replace(SIDEBAR_SLOT, "/other", { sessionFile: "/s/b.jsonl" });
    await flush();
    expect(old.disposed).toBe(true);
    expect((fresh as FakeSession).options).toEqual({ cwd: "/other", sessionFile: "/s/b.jsonl" });
    expect(registry.record(fresh.key)?.sessionFile).toBe("/s/b.jsonl");
    // Without a file, replace still starts an empty chat.
    const empty = registry.replace(SIDEBAR_SLOT, "/w");
    expect((empty as FakeSession).options).toEqual({ cwd: "/w" });
  });
});
