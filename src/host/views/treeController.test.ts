import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { KeyValueStore } from "../ports";
import { FakeSession, memoryLogger } from "../webview/testing";
import { appendRecords, assistant, header, removeDir, tempDir, touchLater, user, writeSession } from "./testFixtures";
import { type FocusedChat, SessionTreeController, TREE_FILTER_KEY, type TreeState } from "./treeController";
import type { WatchFn } from "./watch";

const T = (minute: number) => `2026-11-30T10:${String(minute).padStart(2, "0")}:00.000Z`;

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

let dir: string;
let focused: FocusedChat | undefined;
let store: MemoryStore;
let triggers: Map<string, () => void>;
let controller: SessionTreeController;

const watch: WatchFn = (target, onChange) => {
  triggers.set(target, onChange);
  return { closed: false, close: () => triggers.delete(target) };
};

function make(): SessionTreeController {
  controller = new SessionTreeController({
    focused: () => focused,
    store,
    homeDir: "",
    logger: memoryLogger(),
    watch,
    debounceMs: 1,
  });
  return controller;
}

function next(c: SessionTreeController, kind: TreeState["kind"]): Promise<TreeState> {
  return new Promise((resolve) => {
    const off = c.onDidChange(() => {
      if (c.state.kind !== kind) return;
      off();
      resolve(c.state);
    });
  });
}

const ids = (state: TreeState) => (state.kind === "ready" ? [...state.tree.nodes.keys()] : []);

beforeEach(() => {
  dir = tempDir();
  focused = undefined;
  store = new MemoryStore();
  triggers = new Map();
});

afterEach(() => {
  controller?.dispose();
  removeDir(dir);
});

describe("SessionTreeController", () => {
  it("follows the focused chat: no chat, no file yet, then its file", async () => {
    const c = make();
    c.sync();
    expect(c.state).toEqual({ kind: "noChat" });

    const chat = new FakeSession({ cwd: "/w" }, "k1");
    focused = { session: chat, file: undefined, leafId: undefined };
    c.sync();
    expect(c.state).toEqual({ kind: "noFile" });
    expect(c.session).toBe(chat);

    const file = writeSession(dir, "s.jsonl", [header("s", "/w"), user("u1", null, T(1), "hello")]);
    focused = { session: chat, file, leafId: "u1" };
    const ready = next(c, "ready");
    c.sync();
    expect(c.state.kind).toBe("loading");
    expect(ids(await ready)).toEqual(["u1"]);
    expect(triggers.has(file)).toBe(true);
  });

  it("says that an incognito chat has no tree (Pi keeps it in memory)", () => {
    const c = make();
    const chat = new FakeSession({ cwd: "/w", incognito: true }, "k1");
    focused = { session: chat, file: undefined, leafId: "u1" };
    c.sync();
    expect(c.state).toEqual({ kind: "incognito" });
  });

  it("re-reads the file when it changes and reshapes when the leaf moves", async () => {
    const chat = new FakeSession({ cwd: "/w" }, "k1");
    const file = writeSession(dir, "s.jsonl", [
      header("s", "/w"),
      user("u1", null, T(1), "a"),
      assistant("a1", "u1", T(2), "b"),
    ]);
    focused = { session: chat, file, leafId: "a1" };
    const c = make();
    let ready = next(c, "ready");
    c.sync();
    await ready;

    appendRecords(file, [assistant("a2", "u1", T(3), "other branch")]);
    touchLater(file);
    ready = next(c, "ready");
    triggers.get(file)?.();
    const state = await ready;
    expect(ids(state)).toContain("a2");
    expect(state.kind === "ready" && state.tree.currentId).toBe("a1");

    focused = { session: chat, file, leafId: "a2" };
    c.sync();
    expect(c.state.kind === "ready" && c.state.tree.currentId).toBe("a2");

    // Nothing changed: no event.
    let events = 0;
    c.onDidChange(() => events++);
    c.sync();
    expect(events).toBe(0);
  });

  it("remembers the filter", async () => {
    store.data.set(TREE_FILTER_KEY, "user-only");
    const chat = new FakeSession({ cwd: "/w" }, "k1");
    const file = writeSession(dir, "s.jsonl", [
      header("s", "/w"),
      user("u1", null, T(1), "a"),
      assistant("a1", "u1", T(2), "b"),
    ]);
    focused = { session: chat, file, leafId: undefined };
    const c = make();
    expect(c.filter).toBe("user-only");
    const ready = next(c, "ready");
    c.sync();
    expect(ids(await ready)).toEqual(["u1"]);
    c.setFilter("default");
    expect(store.data.get(TREE_FILTER_KEY)).toBe("default");
    expect(ids(c.state)).toEqual(["u1", "a1"]);
  });

  it("says when the file is gone", async () => {
    const chat = new FakeSession({ cwd: "/w" }, "k1");
    focused = { session: chat, file: path.join(dir, "gone.jsonl"), leafId: null };
    const c = make();
    const missing = next(c, "missing");
    c.sync();
    expect(await missing).toEqual({ kind: "missing", file: path.join(dir, "gone.jsonl") });
    expect(fs.existsSync(path.join(dir, "gone.jsonl"))).toBe(false);
  });
});
