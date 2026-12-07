// Incognito chats (core.md §9.6): Pi runs with `--no-session` in a private temporary folder, checkpoints stay in
// memory, nothing is logged, and nothing that would write the conversation to a file is offered.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckpointService, IncognitoFolders } from "../ports";
import { ev, messageEntry, toolEnd, toolStart, userMessage } from "./testing/events";
import { createHarness, type HarnessOptions, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

type Harness = Awaited<ReturnType<typeof createHarness>>;

function folders() {
  const made: { path: string; dispose: ReturnType<typeof vi.fn> }[] = [];
  const service: IncognitoFolders = {
    create: async () => {
      const folder = { path: `/tmp/pi-atelier-incognito-501/c-${made.length + 1}`, dispose: vi.fn(async () => {}) };
      made.push(folder);
      return folder;
    },
  };
  return { service, made };
}

/** A shared checkpoint service that must never be asked for a store. */
function untouchableCheckpoints(): CheckpointService & { forCwd: ReturnType<typeof vi.fn> } {
  return {
    forCwd: vi.fn(() => {
      throw new Error("an incognito chat must not use the shared checkpoint store");
    }),
  };
}

/** An incognito chat whose first Pi already holds a short conversation (so the rows carry entry ids). */
async function incognito(options: HarnessOptions = {}) {
  const temp = folders();
  const getLaunchEnv = vi.fn(async () => ({ PIA_GUARD_CONFIG: "{}" }));
  const checkpoints = untouchableCheckpoints();
  const h = await createHarness({
    incognito: true,
    deps: { incognitoFolders: temp.service, getLaunchEnv, checkpoints },
    setup: (conn, index) => {
      if (index !== 0) return;
      conn.entries.push(messageEntry("e1", null, userMessage("What does src/server.ts do?", NOW)));
      conn.leafId = "e1";
    },
    ...options,
  });
  await h.settle();
  return { h, temp, getLaunchEnv, checkpoints };
}

function gated(h: Harness, id: string, name: string, args: Record<string, unknown>) {
  h.emit(ev.agentStart(), ev.turnStart());
  h.assistant([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse" });
  h.emit(toolStart(id, name, args));
  return h.bridge.gate({ toolCallId: id, tool: name, input: args });
}

function notices(h: Harness): string[] {
  return h.rows().flatMap((row) => (row.kind === "notice" ? [row.code] : []));
}

describe("incognito chat: launch", () => {
  it("starts Pi with --no-session, its own logger and its private temporary folder", async () => {
    const { h, temp, getLaunchEnv } = await incognito();
    expect(h.session.incognito).toBe(true);
    const launch = h.launcher.launches[0];
    expect(launch?.noSession).toBe(true);
    expect(launch?.sessionFile).toBeUndefined();
    expect(launch?.logger).toBeDefined();
    expect(launch?.logger).not.toBe(h.deps.logger);
    const dir = temp.made[0]?.path;
    expect(dir).toBeDefined();
    expect(launch?.env).toMatchObject({ TMPDIR: dir, TMP: dir, TEMP: dir });
    // The guard's full outputs go below the same folder.
    expect(getLaunchEnv).toHaveBeenCalledWith({ tempDir: dir });
    expect(h.snap.session?.file).toBeUndefined();
  });

  it("a normal chat launches as before", async () => {
    const getLaunchEnv = vi.fn(async () => ({}));
    const h = await createHarness({ deps: { getLaunchEnv } });
    await h.settle();
    expect(h.session.incognito).toBe(false);
    expect(h.launcher.launches[0]?.noSession).toBeUndefined();
    expect(h.launcher.launches[0]?.env).not.toHaveProperty("TMPDIR");
    expect(getLaunchEnv).toHaveBeenCalledWith(undefined);
  });

  it("cannot be combined with a session file", async () => {
    await expect(
      createHarness({ incognito: true, sessionFile: "/home/dev/.pi/agent/sessions/x.jsonl" }),
    ).rejects.toThrow(/incognito/);
  });

  it("deletes its temporary folder after Pi has stopped, and keeps one folder across restarts", async () => {
    const { h, temp } = await incognito();
    await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(h.launcher.launches).toHaveLength(2);
    expect(temp.made).toHaveLength(1);
    expect(h.launcher.launches[1]?.env).toMatchObject({ TMPDIR: temp.made[0]?.path });
    const connection = h.conn;
    await h.session.dispose();
    expect(connection.alive).toBe(false);
    expect(temp.made[0]?.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("incognito chat: nothing is logged", () => {
  it("approvals, a crash and a restart leave no log line", async () => {
    const { h } = await incognito();
    // Allowed by policy, then a call the user answers.
    expect(gated(h, "c1", "bash", { command: "ls -la" }).reply0?.d).toBe("allow");
    const gate = gated(h, "c2", "bash", { command: "npm test" });
    const id = h.snap.approvals[0]?.id ?? "";
    await h.intent({ kind: "approval.resolve", id, decision: "allow" });
    expect(gate.reply0?.d).toBe("allow");
    h.conn.crash({ code: 1, stderrTail: "secret project details" });
    await h.settle();
    await h.intent({ kind: "model.list" });
    await h.settle();
    expect(h.logged).toEqual([]);
    expect(h.infos).toEqual([]);
  });

  it("a normal chat still logs its approvals", async () => {
    const h = await createHarness();
    gated(h, "c1", "bash", { command: "ls -la" });
    expect(h.infos.some((line) => line.startsWith("approval: "))).toBe(true);
  });

  it("a refused link is not logged", async () => {
    const { h } = await incognito();
    const openLink = vi.spyOn(h.actions, "openLink");
    await h.intent({ kind: "open.link", url: "file:///etc/passwd" });
    expect(openLink).toHaveBeenCalledWith("file:///etc/passwd", { quiet: true });
  });
});

describe("incognito chat: checkpoints stay in memory", () => {
  it("records a shell run in the chat's own store, never in the shared one", async () => {
    const { h, checkpoints } = await incognito();
    const gate = gated(h, "c1", "bash", { command: "npm test" });
    const id = h.snap.approvals[0]?.id ?? "";
    await h.intent({ kind: "approval.resolve", id, decision: "allow" });
    expect(gate.reply0?.d).toBe("allow");
    h.emit(toolEnd("c1", "bash", "12 passed"));
    await h.settle();
    const store = (h.session as unknown as { memoryCheckpoints: { cachedRecords(): readonly unknown[] } })
      .memoryCheckpoints;
    expect(store.cachedRecords()).toEqual([expect.objectContaining({ kind: "untracked", cause: "shell" })]);
    expect(checkpoints.forCwd).not.toHaveBeenCalled();
    await h.session.dispose();
    expect(store.cachedRecords()).toEqual([]);
  });
});

describe("incognito chat: restarts", () => {
  it("a settings change that needs a new process does not restart Pi; the chat says so once", async () => {
    const { h } = await incognito();
    h.session.applyConfigChange("restart-session");
    await h.settle();
    h.session.applyConfigChange("restart-session");
    await h.settle();
    expect(h.launcher.launches).toHaveLength(1);
    expect(notices(h)).toEqual(["incognitoRestartSkipped"]);
    h.expectMirrored();
  });

  it("restarts for a settings change while nothing has been said yet", async () => {
    const h = await createHarness({ incognito: true });
    await h.settle();
    h.session.applyConfigChange("restart-session");
    await h.settle();
    expect(h.launcher.launches).toHaveLength(2);
    expect(notices(h)).toEqual([]);
  });

  it("Restart Pi asks first; cancelling keeps the process and the conversation", async () => {
    const { h } = await incognito();
    h.actions.incognitoRestartAnswer = false;
    const result = await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(result).toEqual({ ok: true, data: null });
    expect(h.actions.calls.map((call) => call.name)).toContain("confirmIncognitoRestart");
    expect(h.launcher.launches).toHaveLength(1);
    expect(h.rows().some((row) => row.kind === "user")).toBe(true);
  });

  it("a confirmed restart starts an empty conversation and says that the old one is gone", async () => {
    const { h } = await incognito();
    await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(h.launcher.launches).toHaveLength(2);
    expect(h.launcher.launches[1]?.noSession).toBe(true);
    expect(h.rows().some((row) => row.kind === "user")).toBe(false);
    expect(notices(h)).toEqual(["incognitoRestarted"]);
    h.expectMirrored();
  });

  it("after a crash, the next start says that the conversation is gone", async () => {
    const { h } = await incognito();
    h.conn.crash({ code: 1 });
    await h.settle();
    await h.intent({ kind: "model.list" });
    await h.settle();
    expect(h.launcher.launches).toHaveLength(2);
    expect(notices(h)).toContain("incognitoRestarted");
  });
});

describe("incognito chat: what it does not offer", () => {
  it("has no /export or /tree, and refuses them and Pi's terminal", async () => {
    const { h } = await incognito();
    const names = h.snap.commands.map((command) => command.name);
    expect(names).not.toContain("export");
    expect(names).not.toContain("tree");
    expect(names).toContain("compact");
    const exported = await h.intent({ kind: "slash.run", name: "export" });
    expect(exported).toMatchObject({ ok: false, error: { code: "refused" } });
    const tree = await h.intent({ kind: "slash.run", name: "tree" });
    expect(tree).toMatchObject({ ok: false, error: { code: "refused" } });
    const terminal = await h.intent({ kind: "open.terminal" });
    expect(terminal).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(h.actions.calls.map((call) => call.name)).not.toContain("openInTerminal");
    expect(h.conn.requests.map((request) => request.type)).not.toContain("export_html");
  });

  it("approval cards offer session rules only, so nothing is stored", async () => {
    const { h } = await incognito();
    gated(h, "c1", "bash", { command: "npm test" });
    const vm = h.snap.approvals[0];
    expect(vm?.suggestedRules.length).toBeGreaterThan(0);
    expect(vm?.suggestedRules.every((rule) => rule.scope === "session")).toBe(true);
    const rule = vm?.suggestedRules[0];
    await h.intent({ kind: "approval.resolve", id: vm?.id ?? "", decision: "allowRule", ruleId: rule?.id ?? "" });
    expect(h.workspaceStorage.data.size).toBe(0);
    expect(h.userStorage.data.size).toBe(0);
  });
});
