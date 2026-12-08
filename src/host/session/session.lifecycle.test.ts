import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiCommandError, PiLaunchError } from "../ports";
import {
  assistantMessage,
  ev,
  messageEnd,
  messageStart,
  streamText,
  toolEnd,
  toolStart,
  userEntry,
  userMessage,
} from "./testing/events";
import { BRIDGE_PATH, makeHello } from "./testing/fakes";
import { createHarness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("starting Pi", () => {
  it("starts lazily when the chat becomes visible, hands the bridge its token and loads the session", async () => {
    const h = await createHarness({
      noStart: true,
      setup: (conn) => {
        conn.entries.push(userEntry("u1", null, "Hello there", 1));
        conn.leafId = "u1";
      },
    });
    expect(h.launcher.launches).toHaveLength(0);
    expect(h.snap.link.state).toBe("cold");

    h.session.setVisible(true);
    await h.settle();

    const launch = h.launcher.launches[0];
    expect(launch).toMatchObject({
      cwd: "/work/app",
      trust: "ask",
      extensions: [BRIDGE_PATH, expect.any(String), expect.any(String)],
    });
    expect(launch?.env?.PIA_BRIDGE_TOKEN).toMatch(/^[0-9a-f]{48}$/);
    expect(h.snap.link).toEqual({ state: "ready", piVersion: "1.0.2" });
    expect(h.snap.session).toMatchObject({ id: "s1", cwd: "/work/app", leafId: "u1" });
    expect(h.snap.model).toMatchObject({
      provider: "local",
      id: "qwen3-coder-30b",
      local: true,
      reasoning: true,
      thinking: "medium",
      contextWindow: 32_768,
    });
    expect(h.snap.context).toEqual({ tokens: 1_250, window: 32_768, percent: 4, autoCompact: true });
    expect(h.snap.rows).toMatchObject([{ id: "e:u1", kind: "user", text: "Hello there" }]);
    expect(h.snap.commands.map((c) => c.name)).toContain("review");
    expect(h.snap.commands.map((c) => c.name)).not.toContain("pia");
    expect(h.titles.at(-1)).toBe("Hello there");
    expect(h.session.busy).toBe(false);
    h.expectMirrored();
  });

  it("subscribes synchronously after launch so the early hello is not missed", async () => {
    const h = await createHarness();
    // The fake delivers the hello on the macrotask after the bridge is created (like the real connection).
    expect(h.bridge.hello).toBeDefined();
    expect(h.conn.listenerCount).toBeGreaterThan(0);
    expect(h.snap.link.state).toBe("ready");
  });

  it("shows Pi missing / too old as onboarding, and retries detection on request", async () => {
    const h = await createHarness({
      launcher: { locate: { ok: false, failure: { reason: "notFound", searched: ["PATH", "~/.pi/agent/bin/pi"] } } },
    });
    expect(h.snap.onboarding).toEqual({ kind: "piMissing", searched: ["PATH", "~/.pi/agent/bin/pi"] });
    expect(h.snap.link.state).toBe("cold");
    const send = await h.intent({ kind: "send", text: "hi", delivery: "auto" });
    expect(send).toMatchObject({ ok: false, error: { code: "notReady" } });

    h.launcher.options.locate = {
      ok: false,
      failure: { reason: "tooOld", found: { path: "/bin/pi", version: "0.9.0", source: "path" }, minimum: "1.0.0" },
    };
    await h.intent({ kind: "onboarding.action", action: "retryDetect" });
    await h.settle();
    expect(h.launcher.invalidated).toBe(1);
    expect(h.snap.onboarding).toEqual({ kind: "piTooOld", version: "0.9.0", minVersion: "1.0.0" });

    h.launcher.options.locate = { ok: true };
    await h.intent({ kind: "onboarding.action", action: "retryDetect" });
    await h.settle();
    expect(h.snap.onboarding).toBeUndefined();
    expect(h.snap.link.state).toBe("ready");
    h.expectMirrored();
  });

  it("maps launcher errors: no model → setup panel, other exits → crashed with the stderr tail", async () => {
    const noModel = await createHarness({
      launcher: {
        launchError: new PiLaunchError("exited", "Pi exited", {
          exitCode: 1,
          stderrTail: "No models available. Use /login",
        }),
      },
    });
    expect(noModel.snap.onboarding).toEqual({ kind: "noModel" });
    expect(noModel.snap.link.state).toBe("cold");
    noModel.expectMirrored();

    const crash = await createHarness({
      launcher: {
        launchError: new PiLaunchError("exited", "Pi exited", {
          exitCode: 1,
          stderrTail: "Error: Cannot find module './bridge.mjs'",
        }),
      },
    });
    expect(crash.snap.link).toMatchObject({
      state: "crashed",
      error: "exit:1",
      stderrTail: "Error: Cannot find module './bridge.mjs'",
    });
    expect(crash.snap.onboarding).toBeUndefined();

    const locate = await createHarness({
      launcher: {
        launchError: new PiLaunchError("locate", "not found", {
          locateFailure: { reason: "notExecutable", path: "/x/pi", detail: "EACCES" },
        }),
      },
    });
    expect(locate.snap.onboarding).toEqual({ kind: "piMissing", searched: ["/x/pi"], configuredPath: "/x/pi" });
  });

  it("restricts modes and passes --no-approve in an untrusted workspace", async () => {
    const h = await createHarness({ trusted: false, config: { defaultMode: "auto" } });
    expect(h.snap.modes).toEqual(["ask", "plan"]);
    expect(h.snap.mode).toBe("ask");
    expect(h.snap.trust).toEqual({ workspace: false, project: "untrusted" });
    expect(h.snap.onboarding).toEqual({ kind: "untrusted" });
    expect(h.launcher.launches[0]?.trust).toBe("noApprove");
    expect(await h.intent({ kind: "mode.set", mode: "auto" })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await h.intent({ kind: "onboarding.action", action: "dismiss" })).toEqual({ ok: true, data: null });
    expect(h.snap.onboarding).toBeUndefined();
    h.expectMirrored();
  });

  it("treats a missing hello as a missing bridge", async () => {
    const h = await createHarness({ launcher: { autoHello: false } });
    h.bridge.failHello("timeout");
    await h.settle();
    expect(h.conn.disposed).toBe(true);
    expect(h.snap.link).toMatchObject({ state: "crashed", error: "bridge-missing" });
    expect(h.lastRow("notice")).toMatchObject({ code: "bridgeMissing", level: "error" });
    h.expectMirrored();
  });
});

describe("crash and restart", () => {
  it("marks the interrupted run, then restarts with the same session file", async () => {
    const h = await createHarness({
      setup: (conn) => {
        conn.state.sessionFile = "/home/dev/.pi/agent/sessions/x.jsonl";
      },
    });
    await h.intent({ kind: "send", text: "Refactor the router", delivery: "auto" });
    h.emit(ev.agentStart(), ev.turnStart());
    const user = userMessage("Refactor the router", NOW);
    h.emit(messageStart(user), messageEnd(user));
    h.emit(messageStart(assistantMessage([], { timestamp: NOW + 1 })), ...streamText(0, "Starting with", 20));
    await h.settle();
    expect(h.session.busy).toBe(true);

    h.conn.crash({ code: 1, stderrTail: "FATAL: out of memory" });
    await h.settle();
    const assistant = h.lastRow("assistant");
    expect(assistant).toMatchObject({
      status: "aborted",
      blocks: [{ kind: "text", text: "Starting with", done: true }],
    });
    expect(h.lastRow("notice")).toMatchObject({ code: "interrupted", level: "warning" });
    expect(h.snap.link).toEqual({
      state: "crashed",
      piVersion: "1.0.2",
      error: "exit:1",
      stderrTail: "FATAL: out of memory",
    });
    expect(h.snap.run.phase).toBe("idle");
    expect(h.session.busy).toBe(false);
    h.expectMirrored();

    const restart = await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(restart).toEqual({ ok: true, data: null });
    expect(h.launcher.launches).toHaveLength(2);
    expect(h.launcher.launches[1]?.sessionFile).toBe("/home/dev/.pi/agent/sessions/x.jsonl");
    expect(h.snap.link.state).toBe("ready");
    expect(h.mirror.resyncs).toBeGreaterThan(0);
    h.expectMirrored();
  });

  it("shows the blocking crashed panel after three crashes in a minute", async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++) {
      h.conn.crash({ code: 139, stderrTail: `segfault ${i}` });
      await h.settle();
      if (i < 2) {
        expect(h.snap.onboarding).toBeUndefined();
        // The next need starts Pi again.
        await h.intent({ kind: "model.list" });
        await h.settle();
      }
    }
    expect(h.snap.onboarding).toEqual({ kind: "crashed", detail: "segfault 2" });
    expect(await h.intent({ kind: "model.list" })).toMatchObject({ ok: false, error: { code: "notReady" } });
    expect(h.launcher.launches).toHaveLength(3);
    h.expectMirrored();
  });
});

describe("bridge checks", () => {
  it("restarts Pi instead of sending a prompt when the bridge command is gone", async () => {
    const h = await createHarness({
      setup: (conn, index) => {
        if (index === 0) conn.on("get_commands", () => ({ commands: [] }));
      },
    });
    const result = await h.intent({ kind: "send", text: "hello", delivery: "auto" });
    await h.settle();
    expect(result).toEqual({ ok: true, data: { disposition: "started" } });
    expect(h.launcher.connections[0]?.requests.some((r) => r.type === "prompt")).toBe(false);
    expect(h.launcher.connections[1]?.requests.find((r) => r.type === "prompt")?.params).toEqual({ message: "hello" });
    expect(h.rows().some((r) => r.kind === "notice" && r.code === "bridgeMissing")).toBe(true);
    h.expectMirrored();
  });

  it("stops Pi when a tool that needed approval ran without a gate", async () => {
    const h = await createHarness();
    h.emit(ev.agentStart(), ev.turnStart());
    h.assistant([{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "rm -rf build" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("c1", "bash", { command: "rm -rf build" }), toolEnd("c1", "bash", "", false));
    await h.settle();
    expect(h.conn.disposed).toBe(true);
    expect(h.snap.link).toMatchObject({ state: "crashed", error: "bridge-missing" });
    expect(h.rows().some((r) => r.kind === "notice" && r.code === "bridgeMissing")).toBe(true);
    h.expectMirrored();
  });

  it("does not flag read-only tools or calls that were gated", async () => {
    const h = await createHarness();
    h.emit(ev.agentStart(), ev.turnStart());
    h.assistant(
      [
        { type: "toolCall", id: "r1", name: "read", arguments: { path: "a.txt" } },
        { type: "toolCall", id: "b1", name: "bash", arguments: { command: "ls" } },
      ],
      { stopReason: "toolUse" },
    );
    h.emit(toolStart("r1", "read", { path: "a.txt" }), toolStart("b1", "bash", { command: "ls" }));
    const gate = h.bridge.gate({ toolCallId: "b1", tool: "bash", input: { command: "ls" } });
    await h.intent({ kind: "approval.resolve", id: h.snap.approvals[0]?.id ?? "", decision: "allow" });
    expect(gate.reply0).toEqual({ t: "gateReply", d: "allow" });
    h.emit(toolEnd("r1", "read", "alpha"), toolEnd("b1", "bash", "a.txt"));
    await h.settle();
    expect(h.conn.disposed).toBe(false);
    expect(h.snap.link.state).toBe("ready");
  });

  it("reloads everything when the bridge reports a new session", async () => {
    const h = await createHarness();
    h.conn.entries.push(userEntry("n1", null, "In the new session", 9));
    h.conn.leafId = "n1";
    h.conn.state.sessionId = "s2";
    h.bridge.sayHello(makeHello({ sessionId: "s2", reason: "new" }));
    await h.settle();
    expect(h.snap.session?.id).toBe("s2");
    expect(h.snap.rows).toMatchObject([{ id: "e:n1" }]);
    h.expectMirrored();
  });
});

describe("visibility", () => {
  it("emits nothing while hidden, notifies about approvals, and resyncs on return", async () => {
    const h = await createHarness();
    const batches = h.mirror.batches;
    h.session.setVisible(false);
    h.emit(ev.agentStart(), ev.turnStart());
    h.assistant([{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("c1", "bash", { command: "npm test" }));
    h.bridge.gate({ toolCallId: "c1", tool: "bash", input: { command: "npm test" } });
    await h.settle(500);
    expect(h.mirror.batches).toBe(batches);
    expect(h.actions.calls.find((c) => c.name === "notifyNotice")?.args).toEqual([
      { kind: "approvalWaiting", tool: "bash" },
      "k1",
    ]);
    const resyncs = h.mirror.resyncs;
    h.session.setVisible(true);
    expect(h.mirror.resyncs).toBe(resyncs + 1);
    expect(h.mirror.snapshot.approvals).toHaveLength(1);
    h.expectMirrored();
  });

  it("does not notify when the setting is off", async () => {
    const h = await createHarness({ config: { notifyWhenHidden: false } });
    h.session.setVisible(false);
    h.emit(ev.agentStart(), ev.turnStart());
    h.assistant([{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "make" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("c1", "bash", { command: "make" }));
    h.bridge.gate({ toolCallId: "c1", tool: "bash", input: { command: "make" } });
    await h.settle();
    expect(h.actions.calls.some((c) => c.name === "notifyNotice")).toBe(false);
  });

  it("disposes the process", async () => {
    const h = await createHarness();
    await h.session.dispose();
    expect(h.conn.disposed).toBe(true);
    expect(h.bridge.disposed).toBe(true);
  });
});

describe("Stop and Restart at awkward moments", () => {
  it("Stop while a prompt is being accepted stops the run that starts afterwards", async () => {
    const h = await createHarness();
    let accept: (value: { disposition: "started" }) => void = () => {};
    // Pi's preprocessing (input handlers, a compaction before the run) holds the prompt's answer.
    h.conn.on("prompt", () => new Promise((resolve) => (accept = resolve)));
    const sending = h.session.handleIntent({ kind: "send", text: "do it", delivery: "auto" });
    for (let i = 0; i < 50 && h.prompts().length === 0; i++) await vi.advanceTimersByTimeAsync(5);
    expect(h.prompts()).toHaveLength(1);
    await h.intent({ kind: "abort" });
    const aborts = () => h.conn.requests.filter((r) => r.type === "abort").length;
    expect(aborts()).toBe(1); // Pi drops this one: its run has not started
    accept({ disposition: "started" });
    await sending;
    h.emit(ev.agentStart());
    await h.settle();
    expect(aborts()).toBe(2);
    h.emit(ev.agentEnd(), ev.settled(true));
    await h.settle();
    // The next run is not stopped.
    h.conn.on("prompt", () => ({ disposition: "started" }));
    await h.intent({ kind: "send", text: "again", delivery: "auto" });
    h.emit(ev.agentStart());
    await h.settle();
    expect(aborts()).toBe(2);
  });

  it("Restart during the handshake ends with a running Pi", async () => {
    const h = await createHarness({ noStart: true, launcher: { autoHello: false } });
    h.session.setVisible(true);
    await vi.advanceTimersByTimeAsync(5); // launched, waiting for the hello
    expect(h.launcher.launches).toHaveLength(1);
    h.launcher.options.autoHello = true; // the next process says hello at once
    const result = await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(result).toEqual({ ok: true, data: null });
    expect(h.launcher.launches).toHaveLength(2);
    expect(h.snap.link.state).toBe("ready");
  });
});

describe("a transcript that cannot be loaded", () => {
  const tooLarge = () => {
    throw new PiCommandError("get_entries", "the response was larger than the size limit and was dropped");
  };

  it("says so in the chat when the session cannot be read at start", async () => {
    const h = await createHarness({ setup: (conn) => conn.on("get_entries", tooLarge) });
    expect(h.snap.link.state).toBe("ready");
    expect(h.rows()).toEqual([
      expect.objectContaining({
        kind: "notice",
        code: "loadFailed",
        level: "error",
        text: "get_entries: the response was larger than the size limit and was dropped",
      }),
    ]);
    h.expectMirrored();
  });

  it("says so once when a reload fails, and keeps what was shown", async () => {
    const h = await createHarness({
      setup: (conn) => {
        conn.entries.push(userEntry("u1", null, "Hello there", 1));
        conn.leafId = "u1";
      },
    });
    expect(h.rows().map((row) => row.kind)).toEqual(["user"]);
    h.conn.on("get_entries", tooLarge);
    for (const leafId of ["x1", "x2"]) {
      h.bridge.event({ name: "tree", leafId } as never);
      await h.settle();
    }
    expect(h.rows().map((row) => (row.kind === "notice" ? row.code : row.kind))).toEqual(["user", "loadFailed"]);
    h.expectMirrored();
  });
});
