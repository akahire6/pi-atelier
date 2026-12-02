import {
  type Body,
  type BridgeHello,
  type BridgeOpMessage,
  type BridgeStatusMessage,
  encodeGate,
  encodeStatus,
  type GateRequest,
  parseGateReply,
  parseOp,
} from "@shared/protocol/bridge";
import type {
  PiEvent,
  RpcCommandParams,
  RpcCommandType,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResult,
} from "@shared/protocol/pi-rpc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Logger, type PendingGate, PiCommandError, type PiConnection, type PiExitInfo } from "../ports";
import {
  BridgeGoneError,
  BridgeNotReadyError,
  BridgeOpError,
  HostBridgeImpl,
  type HostBridgeOptions,
} from "./hostBridge";

const TOKEN = "unit-token-0123456789abcdef";

type Handler = (params: Record<string, unknown>) => unknown;

class FakeConnection implements PiConnection {
  alive = true;
  readonly pid = 4242;
  readonly responses: RpcExtensionUIResponse[] = [];
  readonly requests: Array<{ type: string; params: Record<string, unknown> }> = [];
  readonly handlers: Partial<Record<RpcCommandType, Handler>> = {};
  private readonly ui = new Set<(request: RpcExtensionUIRequest) => void>();
  private readonly events = new Set<(event: PiEvent) => void>();
  private readonly exits = new Set<(info: PiExitInfo) => void>();
  private nextId = 1;

  request<T extends RpcCommandType>(type: T, params: RpcCommandParams<T>): Promise<RpcResult<T>> {
    this.requests.push({ type, params: params as Record<string, unknown> });
    const handler = this.handlers[type];
    if (!handler) return Promise.reject(new PiCommandError(type, `Unknown command: ${type}`));
    return Promise.resolve().then(() => handler(params as Record<string, unknown>) as RpcResult<T>);
  }
  onEvent(listener: (event: PiEvent) => void) {
    this.events.add(listener);
    return () => this.events.delete(listener);
  }
  onUiRequest(listener: (request: RpcExtensionUIRequest) => void) {
    this.ui.add(listener);
    return () => this.ui.delete(listener);
  }
  respondUi(response: RpcExtensionUIResponse): void {
    this.responses.push(response);
  }
  onExit(listener: (info: PiExitInfo) => void) {
    this.exits.add(listener);
    return () => this.exits.delete(listener);
  }
  onStderr() {
    return () => {};
  }
  async dispose(): Promise<void> {}

  // -- test helpers --
  emitUi(request: Record<string, unknown>): RpcExtensionUIRequest {
    const full = { type: "extension_ui_request", id: `ui-${this.nextId++}`, ...request } as RpcExtensionUIRequest;
    for (const listener of [...this.ui]) listener(full);
    return full;
  }
  emitStatus(body: Body<BridgeStatusMessage>, token = TOKEN): void {
    this.emitUi({ method: "setStatus", statusKey: "pia", statusText: encodeStatus(body, token) });
  }
  emitGate(body: Partial<Body<GateRequest>> = {}, token = TOKEN): RpcExtensionUIRequest {
    const gate: Body<GateRequest> = {
      t: "gate",
      toolCallId: "call_1",
      tool: "bash",
      input: { command: "ls" },
      rev: 0,
      ...body,
    };
    const { title, placeholder } = encodeGate(gate, token);
    return this.emitUi({ method: "input", title, placeholder });
  }
  emitEvent(event: Record<string, unknown>): void {
    for (const listener of [...this.events]) listener(event as PiEvent);
  }
  exit(): void {
    this.alive = false;
    for (const listener of [...this.exits]) listener({ code: 0, signal: null, expected: false, stderrTail: "" });
  }
  get listenerCount(): number {
    return this.ui.size + this.events.size + this.exits.size;
  }
}

const HELLO: Body<BridgeHello> = {
  t: "hello",
  bridgeVersion: "0.1.0",
  piVersion: "1.0.2",
  reason: "startup",
  sessionId: "s-1",
  cwd: "/work",
  trusted: true,
  caps: ["dryRunEdit"],
  tools: [{ name: "read", active: true, source: "builtin" }],
  config: { autoAllow: "readOnly", previewMaxBytes: 1024 },
};

function logger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    debug: () => {},
    info: () => {},
    warn: (message: string) => warnings.push(message),
    error: (message: string) => warnings.push(message),
  };
}

interface FakeBridgeOptions {
  /** What the bridge does for an op; return undefined to send no result. */
  answer?: (op: BridgeOpMessage, conn: FakeConnection) => Body<BridgeStatusMessage> | undefined;
  disposition?: string;
  registered?: boolean;
  /** Send the result only after the prompt response. */
  late?: boolean;
}

/** Makes the fake connection behave like Pi with the bridge loaded. */
function fakeBridge(conn: FakeConnection, options: FakeBridgeOptions = {}): void {
  conn.handlers.get_commands = () => ({
    commands:
      options.registered === false
        ? []
        : [{ name: "pia", source: "extension", sourceInfo: { path: "/x/bridge.mjs", source: "cli" } }],
  });
  conn.handlers.prompt = (params) => {
    const message = String(params.message);
    const parsed = parseOp(message.slice("/pia ".length), TOKEN);
    if (!parsed.ok) throw new Error(`fake bridge got a bad op: ${parsed.error}`);
    const body = options.answer
      ? options.answer(parsed.value, conn)
      : ({
          t: "result",
          id: parsed.value.id,
          ok: true,
          data: { echo: parsed.value.op.name },
        } as Body<BridgeStatusMessage>);
    if (body && !options.late) conn.emitStatus(body);
    if (body && options.late) setTimeout(() => conn.emitStatus(body), 5);
    return { disposition: options.disposition ?? "handled" };
  };
}

const bridges: HostBridgeImpl[] = [];

function create(conn: FakeConnection, options: Partial<HostBridgeOptions> = {}) {
  const log = logger();
  const bridge = new HostBridgeImpl(conn, {
    token: TOKEN,
    logger: log,
    helloTimeoutMs: 5_000,
    probeDelayMs: 60_000,
    resultGraceMs: 30,
    ...options,
  });
  bridges.push(bridge);
  return { bridge, log };
}

async function ready(conn: FakeConnection, options: Partial<HostBridgeOptions> = {}) {
  const made = create(conn, options);
  conn.emitStatus(HELLO);
  await made.bridge.ready;
  return made;
}

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.dispose();
});

describe("HostBridge: recognizing traffic", () => {
  it("resolves ready with the first hello and reports every later hello", async () => {
    const conn = new FakeConnection();
    const { bridge } = create(conn);
    const seen: BridgeHello[] = [];
    bridge.onHello((hello) => seen.push(hello));
    expect(bridge.hello).toBeUndefined();
    conn.emitStatus(HELLO);
    await expect(bridge.ready).resolves.toMatchObject({ sessionId: "s-1", reason: "startup" });
    conn.emitStatus({ ...HELLO, reason: "reload" });
    expect(seen.map((h) => h.reason)).toEqual(["startup", "reload"]);
    expect(bridge.hello?.reason).toBe("reload");
  });

  it("passes foreign UI requests through and keeps bridge traffic to itself", async () => {
    const conn = new FakeConnection();
    const { bridge, log } = await ready(conn);
    const foreign: RpcExtensionUIRequest[] = [];
    bridge.onForeignUiRequest((request) => foreign.push(request));
    bridge.onGate((gate) => gate.reply({ t: "gateReply", d: "recompute" }));

    conn.emitUi({ method: "setStatus", statusKey: "other", statusText: "hi" });
    conn.emitUi({ method: "select", title: "[pia1] looks like ours", options: ["a"] });
    conn.emitUi({ method: "input", title: "Name?", placeholder: "x" });
    conn.emitUi({ method: "notify", message: "hello" });
    conn.emitStatus({ t: "event", event: { name: "log", level: "info", message: "x" } });
    conn.emitGate();
    // A bridge-looking status with another token is dropped and logged, never shown.
    conn.emitStatus(
      { t: "event", event: { name: "log", level: "info", message: "spoof" } },
      "spoofed-token-0123456789",
    );
    conn.emitUi({ method: "setStatus", statusKey: "pia" });

    expect(foreign.map((r) => r.method)).toEqual(["setStatus", "select", "input", "notify"]);
    expect(log.warnings.some((w) => w.includes("bad-token"))).toBe(true);
  });

  it("forwards bridge events", async () => {
    const conn = new FakeConnection();
    const { bridge } = await ready(conn);
    const events: unknown[] = [];
    bridge.onEvent((event) => events.push(event));
    conn.emitStatus({ t: "event", event: { name: "tree", leafId: "e1", editorText: "hi" } });
    conn.emitStatus({ t: "event", event: { name: "inputChanged", toolCallId: "c", tool: "write" } });
    expect(events).toEqual([
      { name: "tree", leafId: "e1", editorText: "hi" },
      { name: "inputChanged", toolCallId: "c", tool: "write" },
    ]);
  });
});

describe("HostBridge: gates", () => {
  it("exposes a gate and answers it once with an encoded reply", async () => {
    const conn = new FakeConnection();
    const { bridge } = await ready(conn);
    const gates: PendingGate[] = [];
    bridge.onGate((gate) => gates.push(gate));
    const request = conn.emitGate({ toolCallId: "call_9", tool: "edit", input: { path: "a" }, rev: 2 });

    expect(gates).toHaveLength(1);
    const gate = gates[0] as PendingGate;
    expect(gate.request).toMatchObject({ toolCallId: "call_9", tool: "edit", rev: 2 });
    expect(gate.pending).toBe(true);
    expect(bridge.hasPendingGates).toBe(true);

    gate.reply({ t: "gateReply", d: "allow", expect: "abc", content: "new" });
    gate.reply({ t: "gateReply", d: "deny", reason: "late" });
    expect(gate.pending).toBe(false);
    expect(bridge.hasPendingGates).toBe(false);
    expect(conn.responses).toHaveLength(1);
    const response = conn.responses[0] as { id: string; value: string };
    expect(response.id).toBe(request.id);
    expect(parseGateReply(response.value, TOKEN)).toEqual({
      ok: true,
      value: { v: 1, k: TOKEN, t: "gateReply", d: "allow", expect: "abc", content: "new" },
    });
  });

  it("cancels an invalid bridge dialog instead of showing it", async () => {
    const conn = new FakeConnection();
    const { bridge, log } = await ready(conn);
    const gates: PendingGate[] = [];
    const foreign: unknown[] = [];
    bridge.onGate((gate) => gates.push(gate));
    bridge.onForeignUiRequest((request) => foreign.push(request));
    const request = conn.emitGate({}, "another-token-0123456789");
    const malformed = conn.emitUi({ method: "input", title: "[pia1] bash x", placeholder: "{" });
    expect(gates).toEqual([]);
    expect(foreign).toEqual([]);
    expect(conn.responses).toEqual([
      { type: "extension_ui_response", id: request.id, cancelled: true },
      { type: "extension_ui_response", id: malformed.id, cancelled: true },
    ]);
    expect(log.warnings).toHaveLength(2);
  });

  it("denies a gate when nobody listens for gates", async () => {
    const conn = new FakeConnection();
    await ready(conn);
    conn.emitGate();
    const response = conn.responses[0] as { value: string };
    expect(parseGateReply(response.value, TOKEN)).toMatchObject({ ok: true, value: { d: "deny" } });
  });

  it("retires gates when their call (or its parent) ends, when the run settles, and on exit", async () => {
    const conn = new FakeConnection();
    const { bridge } = await ready(conn);
    const gates: PendingGate[] = [];
    bridge.onGate((gate) => gates.push(gate));
    conn.emitGate({ toolCallId: "a" });
    conn.emitGate({ toolCallId: "p/1", parentToolCallId: "p" });
    conn.emitGate({ toolCallId: "p/2", parentToolCallId: "p" });
    conn.emitGate({ toolCallId: "b" });
    conn.emitGate({ toolCallId: "c" });
    const gone: string[] = [];
    for (const gate of gates) gate.onGone(() => gone.push(gate.request.toolCallId));
    (gates[3] as PendingGate).reply({ t: "gateReply", d: "allow" }); // answered gates are never "gone"

    conn.emitEvent({ type: "tool_execution_end", toolCallId: "a", toolName: "bash", result: {}, isError: true });
    expect(gone).toEqual(["a"]);
    conn.emitEvent({ type: "tool_execution_end", toolCallId: "p", toolName: "codemode", result: {}, isError: true });
    expect(gone).toEqual(["a", "p/1", "p/2"]);
    conn.emitEvent({ type: "agent_settled" });
    expect(gone).toEqual(["a", "p/1", "p/2", "c"]);
    expect(bridge.hasPendingGates).toBe(false);

    conn.emitGate({ toolCallId: "d" });
    const late = gates.at(-1) as PendingGate;
    conn.exit();
    expect(late.pending).toBe(false);
    const after: string[] = [];
    late.onGone(() => after.push("called at once"));
    expect(after).toEqual(["called at once"]);
    // Replying to a gone gate sends nothing.
    const count = conn.responses.length;
    late.reply({ t: "gateReply", d: "allow" });
    expect(conn.responses).toHaveLength(count);
  });

  it("denyAllPending denies every open gate", async () => {
    const conn = new FakeConnection();
    const { bridge } = await ready(conn);
    bridge.onGate(() => {});
    conn.emitGate({ toolCallId: "x" });
    conn.emitGate({ toolCallId: "y" });
    bridge.denyAllPending("Stopped by the user.");
    expect(bridge.hasPendingGates).toBe(false);
    expect(conn.responses.map((r) => parseGateReply((r as { value: string }).value, TOKEN))).toEqual([
      { ok: true, value: expect.objectContaining({ d: "deny", reason: "Stopped by the user.", terminate: true }) },
      { ok: true, value: expect.objectContaining({ d: "deny", reason: "Stopped by the user.", terminate: true }) },
    ]);
  });
});

describe("HostBridge: ops", () => {
  it("rejects ops before the first hello", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn);
    const { bridge } = create(conn);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeNotReadyError);
    expect(conn.requests).toEqual([]);
  });

  it("checks that /pia exists, sends the op as a prompt and resolves with the result", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, {
      answer: (op) => ({
        t: "result",
        id: op.id,
        ok: true,
        data: { config: { autoAllow: "all", previewMaxBytes: 5 } },
      }),
    });
    const { bridge } = await ready(conn);
    await expect(bridge.op({ name: "config", config: { autoAllow: "all" } })).resolves.toEqual({
      config: { autoAllow: "all", previewMaxBytes: 5 },
    });
    await bridge.configure({ previewMaxBytes: 5 });
    expect(conn.requests.map((r) => r.type)).toEqual(["get_commands", "prompt", "get_commands", "prompt"]);
    const message = String(conn.requests[1]?.params.message);
    expect(message.startsWith("/pia {")).toBe(true);
    expect(conn.requests[1]?.params.streamingBehavior).toBeUndefined();
  });

  it("refuses to send an op when /pia is not registered (the text would go to the model)", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { registered: false });
    const { bridge } = await ready(conn);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeGoneError);
    expect(conn.requests.map((r) => r.type)).toEqual(["get_commands"]);
  });

  it("treats any disposition other than handled as the bridge being gone", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { disposition: "started" });
    const { bridge } = await ready(conn);
    await expect(bridge.op({ name: "ping" })).rejects.toThrow(/started/);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeGoneError);
  });

  it("treats a failed prompt as the bridge being gone", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn);
    conn.handlers.prompt = () => {
      throw new PiCommandError("prompt", "Agent is streaming; specify streamingBehavior");
    };
    const { bridge } = await ready(conn);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeGoneError);
  });

  it("rejects when the bridge handled the op but sent no result", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { answer: () => undefined });
    const { bridge } = await ready(conn);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeGoneError);
  });

  it("waits briefly for a result that arrives after the prompt response", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { late: true });
    const { bridge } = await ready(conn, { resultGraceMs: 500 });
    await expect(bridge.op({ name: "ping" })).resolves.toEqual({ echo: "ping" });
  });

  it("rejects with BridgeOpError when the op failed", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { answer: (op) => ({ t: "result", id: op.id, ok: false, error: "Entry x not found." }) });
    const { bridge } = await ready(conn);
    const error = await bridge.op({ name: "navigate", targetId: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeOpError);
    expect(error).toMatchObject({ op: "navigate", message: "Entry x not found." });
  });

  it("accepts reload only when a new hello arrived", async () => {
    const conn = new FakeConnection();
    let comesBack = true;
    fakeBridge(conn, {
      answer: (op, c) => {
        if (comesBack) c.emitStatus({ ...HELLO, reason: "reload" });
        return { t: "result", id: op.id, ok: true, data: {} };
      },
    });
    const { bridge } = await ready(conn);
    await expect(bridge.op({ name: "reload" })).resolves.toEqual({});
    expect(bridge.hello?.reason).toBe("reload");
    comesBack = false;
    await expect(bridge.op({ name: "reload" })).rejects.toThrow(/No hello after reload/);
  });

  it("rejects pending and later ops when the process exits", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { answer: () => undefined });
    const { bridge } = await ready(conn, { resultGraceMs: 5_000 });
    const pending = bridge.op({ name: "ping" });
    await vi.waitFor(() => expect(conn.requests.map((r) => r.type)).toContain("prompt"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    conn.exit();
    await expect(pending).rejects.toBeInstanceOf(BridgeGoneError);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeGoneError);
  });
});

describe("HostBridge: hello timeout and probe", () => {
  it("rejects ready when no hello arrives in time", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn, { registered: false });
    const { bridge } = create(conn, { helloTimeoutMs: 40, probeDelayMs: 10 });
    await expect(bridge.ready).rejects.toBeInstanceOf(BridgeGoneError);
    // The probe looked for the command and, not finding it, sent nothing to the model.
    expect(conn.requests.map((r) => r.type)).toEqual(["get_commands"]);
  });

  it("rejects ready when the process exits first", async () => {
    const conn = new FakeConnection();
    const { bridge } = create(conn);
    conn.exit();
    await expect(bridge.ready).rejects.toThrow(/exited/);
  });

  it("probes with ping when the startup hello was missed, and the bridge's answer makes it ready", async () => {
    const conn = new FakeConnection();
    let pings = 0;
    fakeBridge(conn, {
      answer: (op, c) => {
        if (op.op.name === "ping" && pings++ === 0) c.emitStatus(HELLO); // a first-ever ping re-sends the hello
        return { t: "result", id: op.id, ok: true, data: { bridgeVersion: "0.1.0" } };
      },
    });
    const { bridge } = create(conn, { probeDelayMs: 10 });
    await expect(bridge.ready).resolves.toMatchObject({ sessionId: "s-1" });
    expect(conn.requests.map((r) => r.type)).toEqual(["get_commands", "prompt"]);
    await expect(bridge.op({ name: "ping" })).resolves.toEqual({ bridgeVersion: "0.1.0" });
  });

  it("receives the startup hello a connection replays after the first subscription (no probe)", async () => {
    // Like src/host/pi: records written before launch() resolved are delivered on the macrotask after the
    // first onEvent/onUiRequest subscription. HostBridge subscribes synchronously in the factory.
    class ReplayingConnection extends FakeConnection {
      private replayed = false;
      override onUiRequest(listener: (request: RpcExtensionUIRequest) => void) {
        const off = super.onUiRequest(listener);
        if (!this.replayed) {
          this.replayed = true;
          setTimeout(() => this.emitStatus(HELLO), 0);
        }
        return off;
      }
    }
    const conn = new ReplayingConnection();
    fakeBridge(conn);
    const { bridge } = create(conn, { probeDelayMs: 60_000 });
    await expect(bridge.ready).resolves.toMatchObject({ reason: "startup" });
    expect(conn.requests).toEqual([]);
  });

  it("does not probe when the hello arrives in time", async () => {
    const conn = new FakeConnection();
    fakeBridge(conn);
    create(conn, { probeDelayMs: 20 });
    conn.emitStatus(HELLO);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(conn.requests).toEqual([]);
  });
});

describe("HostBridge: dispose", () => {
  it("stops listening and fails what is pending", async () => {
    const conn = new FakeConnection();
    const { bridge } = create(conn);
    const gates: PendingGate[] = [];
    bridge.onGate((gate) => gates.push(gate));
    conn.emitStatus(HELLO);
    conn.emitGate();
    bridge.dispose();
    expect(conn.listenerCount).toBe(0);
    expect(gates[0]?.pending).toBe(false);
    await expect(bridge.op({ name: "ping" })).rejects.toBeInstanceOf(BridgeGoneError);
    bridge.dispose();
  });
});
