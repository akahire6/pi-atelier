import { emptySnapshot } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { type PiConnection, PiLaunchError, type PiLauncher, type PiLaunchOptions } from "../ports";
import { FakeSession } from "../webview/testing";
import {
  type ChatSource,
  classifyIntent,
  findChatFor,
  forkIntent,
  labelIntent,
  listOpenChats,
  navigateIntent,
  normalizeSessionName,
  RENAME_PI_ARGS,
  renameSession,
  renameWithPi,
  rowIdOf,
} from "./sessionActions";

class FakeLauncher implements PiLauncher {
  readonly launches: PiLaunchOptions[] = [];
  readonly requests: { type: string; params: unknown }[] = [];
  disposed = 0;
  /** Errors to throw on the next launches, in order. */
  failures: Error[] = [];
  openedFile: string | undefined;

  async locate() {
    return { ok: false as const, failure: { reason: "notFound" as const, searched: [] } };
  }
  invalidate(): void {}
  async cliEnvironment() {
    return undefined;
  }
  async launch(options: PiLaunchOptions): Promise<PiConnection> {
    this.launches.push(options);
    const failure = this.failures.shift();
    if (failure) throw failure;
    const opened = this.openedFile ?? options.sessionFile;
    const connection = {
      alive: true,
      pid: 1,
      request: async (type: string, params: unknown) => {
        this.requests.push({ type, params });
        if (type === "get_state") return { sessionFile: opened, sessionId: "s" };
        return undefined;
      },
      onEvent: () => () => {},
      onUiRequest: () => () => {},
      respondUi: () => {},
      onExit: () => () => {},
      onStderr: () => () => {},
      dispose: async () => {
        this.disposed++;
      },
    };
    return connection as unknown as PiConnection;
  }
}

function source(sessions: FakeSession[], records: Record<string, string> = {}): ChatSource {
  return {
    sessions: () => sessions,
    record: (key) => (records[key] ? { sessionFile: records[key] } : undefined),
  };
}

function withFile(session: FakeSession, file: string | undefined, rows: { id: string; entryId?: string }[] = []) {
  session.current = {
    ...emptySnapshot(session.key),
    session: { id: "s", cwd: session.cwd, leafId: null, ...(file ? { file } : {}) },
    rows: rows.map((row) => ({ kind: "user", text: "x", ...row })) as never,
  };
}

const target = { file: "/sessions/a.jsonl", cwd: "/w", name: "  New\nname " };

describe("rename", () => {
  it("normalizes the name like Pi", () => {
    expect(normalizeSessionName("  a\r\nb  ")).toBe("a b");
  });

  it("starts a short-lived Pi on the file, sets the name and stops it", async () => {
    const launcher = new FakeLauncher();
    await renameWithPi(launcher, target);
    expect(launcher.launches).toEqual([
      {
        cwd: "/w",
        sessionFile: "/sessions/a.jsonl",
        extensions: [],
        trust: "noApprove",
        extraArgs: [...RENAME_PI_ARGS],
      },
    ]);
    expect(launcher.requests).toEqual([
      { type: "get_state", params: {} },
      { type: "set_session_name", params: { name: "New name" } },
    ]);
    expect(launcher.disposed).toBe(1);
  });

  it("retries with extensions when Pi finds no model without them", async () => {
    const launcher = new FakeLauncher();
    launcher.failures = [new PiLaunchError("exited", "Pi exited", { stderrTail: "No models available." })];
    await renameWithPi(launcher, target);
    expect(launcher.launches).toHaveLength(2);
    expect(launcher.launches[1]?.extraArgs).not.toContain("--no-extensions");
    expect(launcher.requests.at(-1)).toEqual({ type: "set_session_name", params: { name: "New name" } });
  });

  it("refuses to rename when Pi opened another file, and still stops it", async () => {
    const launcher = new FakeLauncher();
    launcher.openedFile = "/sessions/other.jsonl";
    await expect(renameWithPi(launcher, target)).rejects.toThrow(/instead of/);
    expect(launcher.requests.map((r) => r.type)).toEqual(["get_state"]);
    expect(launcher.disposed).toBe(1);
  });

  it("goes through the chat that has the session open", async () => {
    const launcher = new FakeLauncher();
    const chat = new FakeSession({ cwd: "/w" }, "k1");
    withFile(chat, "/sessions/a.jsonl");
    const outcome = await renameSession({ source: source([chat]), launcher }, target);
    expect(outcome).toEqual({ ok: true, via: "chat" });
    expect(chat.intents).toEqual([{ kind: "slash.run", name: "name", args: "New name" }]);
    expect(launcher.launches).toEqual([]);
  });

  it("finds a cold chat by its registry record, and reports failures", async () => {
    const launcher = new FakeLauncher();
    const cold = new FakeSession({ cwd: "/w" }, "k2");
    cold.handler = async () => ({ ok: false, error: { code: "notReady", message: "no process" } });
    const chats = source([cold], { k2: "/sessions/a.jsonl" });
    expect(findChatFor(chats, "/sessions/a.jsonl")).toBe(cold);
    expect(await renameSession({ source: chats, launcher }, target)).toEqual({
      ok: false,
      via: "chat",
      error: { code: "notReady", message: "no process" },
    });

    launcher.failures = [new PiLaunchError("spawn", "spawn ENOENT")];
    const outcome = await renameSession({ source: source([]), launcher }, target);
    expect(outcome.ok).toBe(false);
    expect(outcome.via).toBe("process");
  });
});

describe("open chats", () => {
  it("lists each chat's file (snapshot first, then the record) and whether it works", () => {
    const warm = new FakeSession({ cwd: "/w" }, "warm");
    withFile(warm, "/s/warm.jsonl");
    warm.busy = true;
    const cold = new FakeSession({ cwd: "/w" }, "cold");
    const fresh = new FakeSession({ cwd: "/w" }, "fresh");
    expect(listOpenChats(source([warm, cold, fresh], { cold: "/s/cold.jsonl" }))).toEqual([
      { key: "warm", file: "/s/warm.jsonl", busy: true },
      { key: "cold", file: "/s/cold.jsonl", busy: false },
      { key: "fresh", file: undefined, busy: false },
    ]);
  });
});

describe("tree intents", () => {
  it("builds navigation intents; a custom summary needs instructions", () => {
    expect(navigateIntent("e1", "none")).toEqual({ kind: "tree.navigate", entryId: "e1", summarize: "none" });
    expect(navigateIntent("e1", "custom", "  keep the API notes ")).toEqual({
      kind: "tree.navigate",
      entryId: "e1",
      summarize: "custom",
      instructions: "keep the API notes",
    });
    expect(navigateIntent("e1", "custom", "  ")).toEqual({ kind: "tree.navigate", entryId: "e1", summarize: "auto" });
    expect(navigateIntent("e1", "auto", "ignored")).toEqual({
      kind: "tree.navigate",
      entryId: "e1",
      summarize: "auto",
    });
  });

  it("addresses the chat's row for an entry, else the id of a row read from the file", () => {
    const chat = new FakeSession({ cwd: "/w" }, "k");
    withFile(chat, "/s/a.jsonl", [{ id: "r7", entryId: "e9" }]);
    expect(rowIdOf(chat, "e9")).toBe("r7");
    expect(rowIdOf(chat, "e1")).toBe("e:e1");
    expect(rowIdOf(undefined, "e1")).toBe("e:e1");
    expect(labelIntent("e9", "  wip ", chat)).toEqual({ kind: "label.set", rowId: "r7", label: "wip" });
    expect(labelIntent("e9", "   ", chat)).toEqual({ kind: "label.set", rowId: "r7", label: null });
    expect(forkIntent("e1")).toEqual({ kind: "fork", rowId: "e:e1" });
  });

  it("classifies replies, including the 'not available yet' answer of later waves", () => {
    expect(classifyIntent({ ok: true, data: null })).toBe("done");
    expect(classifyIntent({ ok: true, data: { cancelled: true } } as never)).toBe("cancelled");
    expect(
      classifyIntent({ ok: false, error: { code: "failed", message: "tree.navigate is not available yet" } }),
    ).toBe("notAvailable");
    expect(classifyIntent({ ok: false, error: { code: "notFound", message: "row e:x is not loaded" } })).toBe(
      "notInChat",
    );
    expect(classifyIntent({ ok: false, error: { code: "busy", message: "working" } })).toBe("failed");
  });
});
