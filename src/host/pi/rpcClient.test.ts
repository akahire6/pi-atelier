import { once } from "node:events";
import type { PiEvent, RpcExtensionUIRequest } from "@shared/protocol/pi-rpc";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInProcessFakePi,
  type FakePiScript,
  fake,
  fakeRuns,
  type InProcessFakePi,
} from "../../../test/mocks/fake-pi";
import { PiCommandError, PiConnectionClosedError, type PiExitInfo, PiTimeoutError } from "../ports";
import { COMMAND_TIMEOUTS, DEFAULT_COMMAND_TIMEOUT_MS, defaultTimeoutFor, RpcConnection } from "./rpcClient";
import { createTransport, type ProcessHandle, type TransportExit } from "./transport";

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** Adapts the in-process fake Pi to the transport's process handle. */
function inProcessHandle(fakePi: InProcessFakePi): ProcessHandle {
  let listener: ((exit: TransportExit) => void) | undefined;
  let reported: TransportExit | undefined;
  void Promise.all([fakePi.exited, once(fakePi.stdout, "end"), once(fakePi.stderr, "end")]).then(([exit]) => {
    reported = { code: exit.code, signal: exit.signal };
    listener?.(reported);
  });
  return {
    pid: undefined,
    stdin: fakePi.stdin,
    stdout: fakePi.stdout,
    stderr: fakePi.stderr,
    onExit(fn) {
      listener = fn;
      if (reported) fn(reported);
    },
    signal(kind) {
      fakePi.kill(kind === "kill" ? "SIGKILL" : "SIGTERM");
    },
  };
}

const connections: RpcConnection[] = [];

function connect(script: FakePiScript, options: { maxRecordBytes?: number; holdLimit?: number } = {}) {
  const fakePi = createInProcessFakePi(script);
  const logger = makeLogger();
  const transport = createTransport(inProcessHandle(fakePi), { maxRecordBytes: options.maxRecordBytes });
  const connection = new RpcConnection(transport, {
    logger,
    idPrefix: "t",
    holdLimit: options.holdLimit,
    shutdown: { graceMs: 500, terminateMs: 500 },
  });
  connections.push(connection);
  return { connection, logger, fakePi };
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.dispose()));
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

function waitForEvent(connection: RpcConnection, type: string, timeoutMs = 5_000): Promise<PiEvent> {
  return new Promise<PiEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs);
    const unsubscribe = connection.onEvent((event) => {
      if (event.type !== type) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(event);
    });
  });
}

describe("RpcConnection: correlation", () => {
  it("matches responses to requests by id, even out of order", async () => {
    const { connection } = connect({
      responses: {
        // The first request (id t1) is answered late, after the second one.
        get_tree: {
          noResponse: true,
          actions: [
            fake.delay(60),
            fake.emit({
              id: "t1",
              type: "response",
              command: "get_tree",
              success: true,
              data: { tree: [], leafId: "late" },
            }),
          ],
        },
      },
    });
    const settled: string[] = [];
    const tree = connection.request("get_tree", {}).then((data) => {
      settled.push("get_tree");
      return data;
    });
    const state = connection.request("get_state", {}).then((data) => {
      settled.push("get_state");
      return data;
    });
    const [treeData, stateData] = await Promise.all([tree, state]);
    expect(settled).toEqual(["get_state", "get_tree"]);
    expect(treeData.leafId).toBe("late");
    expect(stateData.sessionId).toBe("00000000-0000-7000-8000-000000000000");
  });

  it("sends unique ids and the command fields", async () => {
    const { connection, fakePi } = connect({});
    await Promise.all([
      connection.request("set_session_name", { name: "日本語 ✓" }),
      connection.request("get_state", {}),
      connection.request("get_state", {}),
    ]);
    expect(fakePi.received).toEqual([
      { name: "日本語 ✓", id: "t1", type: "set_session_name" },
      { id: "t2", type: "get_state" },
      { id: "t3", type: "get_state" },
    ]);
  });

  it("rejects with PiCommandError when Pi answers success: false", async () => {
    const { connection } = connect({ responses: { set_model: { success: false, error: "Model not found: x/y" } } });
    const error = await connection.request("set_model", { provider: "x", modelId: "y" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PiCommandError);
    expect(error).toMatchObject({ command: "set_model", message: "Model not found: x/y" });
    // Unknown commands too.
    const unknown = await connection.request("get_fork_messages", {}).catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(PiCommandError);
    expect(unknown).toMatchObject({ message: "Unknown command: get_fork_messages" });
  });
});

describe("RpcConnection: timeouts", () => {
  it("times out one command without affecting the connection, and logs a late answer quietly", async () => {
    const { connection, logger } = connect({
      responses: {
        get_tree: {
          noResponse: true,
          actions: [
            fake.delay(120),
            fake.emit({
              id: "t1",
              type: "response",
              command: "get_tree",
              success: true,
              data: { tree: [], leafId: null },
            }),
          ],
        },
      },
    });
    const error = await connection.request("get_tree", {}, { timeoutMs: 30 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PiTimeoutError);
    expect(error).toMatchObject({ command: "get_tree", timeoutMs: 30 });
    expect(connection.alive).toBe(true);
    await expect(connection.request("get_state", {})).resolves.toMatchObject({ isStreaming: false });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("Late response"));
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("has no default deadline for commands that wait on the model, the user or a user command", () => {
    for (const type of ["abort", "compact", "bash", "prompt", "new_session", "switch_session", "fork"]) {
      expect(defaultTimeoutFor(type)).toBeUndefined();
    }
    expect(defaultTimeoutFor("get_state")).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
    expect(defaultTimeoutFor("get_entries")).toBe(COMMAND_TIMEOUTS.get_entries);
    expect(defaultTimeoutFor("some_future_command")).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
  });

  it("arms no timer for abort", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { connection } = connect({ responses: { abort: { noResponse: true } } });
      const abort = connection.request("abort", {});
      let settled = false;
      void abort.then(
        () => (settled = true),
        () => (settled = true),
      );
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      await Promise.resolve();
      expect(settled).toBe(false);
      void connection.dispose();
      await expect(abort).rejects.toBeInstanceOf(PiConnectionClosedError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RpcConnection: process exit", () => {
  it("rejects every pending request when the process dies, and reports the exit once", async () => {
    const { connection } = connect({
      responses: {
        abort: { noResponse: true },
        get_tree: { noResponse: true, actions: [fake.delay(20), fake.crash("boom: out of memory\n")] },
      },
    });
    const exits: PiExitInfo[] = [];
    connection.onExit((info) => exits.push(info));
    const pendingAbort = connection.request("abort", {}).catch((e: unknown) => e);
    const pendingTree = connection.request("get_tree", {}).catch((e: unknown) => e);
    const [abortError, treeError] = await Promise.all([pendingAbort, pendingTree]);
    for (const error of [abortError, treeError]) {
      expect(error).toBeInstanceOf(PiConnectionClosedError);
      expect(String((error as Error).message)).toContain("signal SIGKILL");
      expect(String((error as Error).message)).toContain("boom: out of memory");
    }
    await tick();
    expect(exits).toEqual([{ code: null, signal: "SIGKILL", expected: false, stderrTail: "boom: out of memory" }]);
    expect(connection.alive).toBe(false);
    await expect(connection.request("get_state", {})).rejects.toBeInstanceOf(PiConnectionClosedError);
    expect(() => connection.respondUi({ type: "extension_ui_response", id: "x", cancelled: true })).not.toThrow();
    // A late subscriber still learns about the exit, asynchronously.
    const late = vi.fn();
    connection.onExit(late);
    expect(late).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(late).toHaveBeenCalledWith(exits[0]);
  });

  it("dispose is idempotent, stops the process in order, and rejects pending requests at once", async () => {
    const { connection, fakePi } = connect({ responses: { get_tree: { noResponse: true } } });
    const exits: PiExitInfo[] = [];
    connection.onExit((info) => exits.push(info));
    const pending = connection.request("get_tree", {}).catch((e: unknown) => e);
    const first = connection.dispose();
    const second = connection.dispose();
    expect(second).toBe(first);
    expect(connection.alive).toBe(false);
    expect(await pending).toBeInstanceOf(PiConnectionClosedError);
    await first;
    await connection.dispose();
    expect(exits).toEqual([{ code: 0, signal: null, expected: true, stderrTail: "" }]);
    // Orderly: stdin was closed (the fake exits with code 0 on end of input), no signal was needed.
    expect(await fakePi.exited).toEqual({ code: 0, signal: null });
    await expect(connection.request("get_state", {})).rejects.toBeInstanceOf(PiConnectionClosedError);
  });
});

describe("RpcConnection: malformed output", () => {
  it("skips garbage, malformed and oversize records, and keeps going", async () => {
    const { connection, logger } = connect(
      {
        startup: [
          fake.garbage("this is not json"),
          fake.raw("42\n"),
          fake.raw('{"type":"response","command":"get_state"}\n'),
          fake.raw(`{"type":"huge","pad":"${"x".repeat(4_000)}"}\n`),
          fake.emit({ type: "response", command: "parse", success: false, error: "Failed to parse command" }),
          fake.emit({ type: "after_the_noise" }),
        ],
      },
      { maxRecordBytes: 1_024 },
    );
    const events: string[] = [];
    connection.onEvent((event) => events.push(event.type));
    await expect(connection.request("get_state", {})).resolves.toBeDefined();
    await tick();
    expect(events).toEqual(["after_the_noise"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("not JSON"), "this is not json");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("record is not an object"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("malformed response"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("without an id"));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("size limit"));
    expect(connection.alive).toBe(true);
  });
});

describe("RpcConnection: a response over the size limit", () => {
  it("fails the request it answers at once, even one without a deadline", async () => {
    const { connection, logger } = connect(
      { responses: { prompt: { success: true, data: { disposition: "started", pad: "x".repeat(4_000) } } } },
      { maxRecordBytes: 1_024 },
    );
    const started = Date.now();
    await expect(connection.request("prompt", { message: "hi" })).rejects.toThrow(/larger than the size limit/);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("size limit"));
    // The connection goes on.
    await expect(connection.request("get_state", {})).resolves.toBeDefined();
  });
});

describe("RpcConnection: ordering", () => {
  it("calls event and UI listeners synchronously, in stdout order", async () => {
    const dialog = { id: "dlg-1", method: "input", title: "[pia1] bash ls", placeholder: "{}" };
    const { connection } = connect({
      prompts: [
        {
          actions: fakeRuns.toolWithDialog({
            toolCallId: "call_1",
            toolName: "bash",
            args: { command: "ls" },
            dialog,
            resultText: "a.txt",
            answer: "Done.",
          }),
        },
      ],
    });
    const log: string[] = [];
    connection.onEvent((event) => {
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
        log.push(`${event.type}:${String((event as { toolCallId?: string }).toolCallId)}`);
      } else {
        log.push(event.type);
      }
    });
    connection.onUiRequest((request) => {
      log.push(`ui:${request.method}:${request.id}`);
      // Answering from inside the listener is allowed.
      connection.respondUi({ type: "extension_ui_response", id: request.id, value: '{"d":"allow"}' });
    });
    const settled = waitForEvent(connection, "agent_settled");
    await expect(connection.request("prompt", { message: "list files" })).resolves.toEqual({ disposition: "started" });
    await settled;

    const start = log.indexOf("tool_execution_start:call_1");
    const ui = log.indexOf("ui:input:dlg-1");
    const answered = log.indexOf("fake_ui_result");
    const end = log.indexOf("tool_execution_end:call_1");
    expect(start).toBeGreaterThan(log.indexOf("message_end"));
    expect(ui).toBe(start + 1);
    expect(answered).toBe(ui + 1);
    expect(end).toBe(answered + 1);
    expect(log.at(-1)).toBe("agent_settled");
    expect(log.filter((entry) => entry === "message_update").length).toBeGreaterThan(3);
  });

  it("holds records that arrive before anyone listens and delivers them in order", async () => {
    const { connection } = connect({
      startup: [
        fake.ui({ id: "s1", method: "setStatus", statusKey: "pia", statusText: "hello" }),
        fake.emit({ type: "extension_error", extensionPath: "/x.ts", event: "session_start", error: "oops" }),
        fake.ui({ id: "s2", method: "notify", message: "ready" }),
      ],
    });
    // Like the launcher: the startup handshake completes before anyone subscribes.
    await connection.request("get_state", {});
    await tick();
    const log: string[] = [];
    connection.onUiRequest((request: RpcExtensionUIRequest) => log.push(`ui:${request.id}`));
    // A second listener added in the same synchronous block still sees the held records.
    connection.onEvent((event) => log.push(`event:${event.type}`));
    expect(log).toEqual([]);
    await tick();
    expect(log).toEqual(["ui:s1", "event:extension_error", "ui:s2"]);
  });

  it("drops the oldest held records beyond the hold limit", async () => {
    const { connection, logger } = connect(
      { startup: [1, 2, 3, 4, 5].map((n) => fake.emit({ type: `e${n}` })) },
      { holdLimit: 3 },
    );
    await connection.request("get_state", {});
    const seen: string[] = [];
    connection.onEvent((event) => seen.push(event.type));
    await tick();
    expect(seen).toEqual(["e3", "e4", "e5"]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("isolates a throwing listener and honors unsubscribe during dispatch", async () => {
    const { connection, logger } = connect({ startup: [fake.emit({ type: "one" }), fake.emit({ type: "two" })] });
    const seen: string[] = [];
    let unsubscribeLater = () => {};
    connection.onEvent(() => {
      throw new Error("listener bug");
    });
    connection.onEvent((event) => {
      seen.push(`a:${event.type}`);
      unsubscribeLater();
    });
    unsubscribeLater = connection.onEvent((event) => seen.push(`b:${event.type}`));
    await connection.request("get_state", {});
    await tick();
    expect(seen).toEqual(["a:one", "a:two"]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('event "one"'), expect.any(Error));
  });
});
