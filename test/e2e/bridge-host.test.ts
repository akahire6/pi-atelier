// The host side (src/host/bridge) against the REAL Pi with the bundled bridge, through a minimal PiConnection
// adapter over the test harness. Run `node esbuild.mjs` first.
//
// The adapter subscribes only after Pi answered its first command, exactly like a launcher that hands the
// connection over once the process is up. Pi has already emitted the startup hello by then (it does so
// before it reads stdin), so every test here also proves that HostBridge recovers it with its ping probe.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BridgeHello, GateRequest } from "@shared/protocol/bridge";
import type {
  PiEvent,
  RpcCommandParams,
  RpcCommandType,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResult,
} from "@shared/protocol/pi-rpc";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BridgeGoneError, BridgeOpError, createHostBridge, HostBridgeImpl } from "../../src/host/bridge";
import { createPiLauncherWith } from "../../src/host/pi";
import {
  type HostBridge,
  type Logger,
  type PendingGate,
  PiCommandError,
  type PiConnection,
  type PiExitInfo,
} from "../../src/host/ports";
import { type MockOpenAIServer, startMockOpenAIServer, text, toolCall, toolResults } from "../mocks/openai-server";
import {
  builtExtension,
  createPiSandbox,
  EXTENSION_VERSION,
  PiHarness,
  type PiRecord,
  piBinPath,
} from "../mocks/pi-harness";

const TOKEN = "pia-host-e2e-token-0123456789";

/** PiConnection over PiHarness. Records before construction are not replayed. */
class HarnessConnection implements PiConnection {
  private readonly ui = new Set<(request: RpcExtensionUIRequest) => void>();
  private readonly events = new Set<(event: PiEvent) => void>();
  private readonly exits = new Set<(info: PiExitInfo) => void>();
  private gone = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly pi: PiHarness) {
    this.unsubscribe = pi.onEvent((record: PiRecord) => {
      if (record.type === "__exit__") {
        this.gone = true;
        const info: PiExitInfo = {
          code: (record.code as number | null) ?? null,
          signal: (record.signal as string | null) ?? null,
          expected: false,
          stderrTail: pi.stderr.slice(-2000),
        };
        for (const listener of [...this.exits]) listener(info);
        return;
      }
      if (record.type === "extension_ui_request") {
        for (const listener of [...this.ui]) listener(record as unknown as RpcExtensionUIRequest);
        return;
      }
      if (record.type === "response") return; // unsolicited responses are not session events
      for (const listener of [...this.events]) listener(record as unknown as PiEvent);
    });
  }

  get alive(): boolean {
    return !this.gone;
  }
  get pid(): number | undefined {
    return this.pi.pid;
  }
  async request<T extends RpcCommandType>(
    type: T,
    params: RpcCommandParams<T>,
    options?: { timeoutMs?: number },
  ): Promise<RpcResult<T>> {
    const response = await this.pi.send({ type, ...(params as object) }, options?.timeoutMs ?? 15_000);
    if (!response.success) throw new PiCommandError(type, response.error ?? "failed");
    return response.data as RpcResult<T>;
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
    const { type: _type, id, ...payload } = response;
    this.pi.respondUi(id, payload as { value: string } | { confirmed: boolean } | { cancelled: true });
  }
  onExit(listener: (info: PiExitInfo) => void) {
    this.exits.add(listener);
    return () => this.exits.delete(listener);
  }
  onStderr() {
    return () => {};
  }
  async dispose(): Promise<void> {
    this.unsubscribe();
  }
}

const quietLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function nextGate(bridge: HostBridge): Promise<PendingGate> {
  return new Promise((resolve) => {
    const off = bridge.onGate((gate) => {
      off();
      resolve(gate);
    });
  });
}

let bridgePath = "";

beforeAll(() => {
  bridgePath = builtExtension("bridge");
});

describe("HostBridge with the real Pi", () => {
  let server: MockOpenAIServer;
  let pi: PiHarness | undefined;
  let host: HostBridge | undefined;
  const dirs: string[] = [];

  beforeEach(async () => {
    server = await startMockOpenAIServer();
  });

  afterEach(async () => {
    host?.dispose();
    host = undefined;
    await pi?.dispose();
    pi = undefined;
    await server.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function start(extensionPath = bridgePath, files: Record<string, string> = {}): Promise<HostBridge> {
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [extensionPath],
      env: { PIA_BRIDGE_TOKEN: TOKEN },
      files,
    });
    host = createHostBridge(new HarnessConnection(pi), { token: TOKEN, logger: quietLogger, helloTimeoutMs: 10_000 });
    return host;
  }

  it("recovers the startup hello it missed with a probe, then runs ops", async () => {
    const bridge = await start();
    const hello = await bridge.ready;
    expect(hello).toMatchObject({ reason: "startup", bridgeVersion: EXTENSION_VERSION, trusted: true });
    expect(await bridge.op({ name: "ping" })).toEqual({ bridgeVersion: EXTENSION_VERSION });
    await bridge.configure({ autoAllow: "nonWrites" });
    expect(await bridge.op({ name: "plan", active: true })).toEqual({ active: true });
    expect(await bridge.op({ name: "plan", active: false })).toEqual({ active: false });
    expect(await bridge.op({ name: "refreshModels" })).toEqual({});
    expect(await bridge.op({ name: "tools.set", active: ["read", "edit"] })).toEqual({ active: ["read", "edit"] });
    const error = await bridge.op({ name: "label", targetId: "missing" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeOpError);

    // reload: a fresh hello arrives (reason "reload") and the op resolves; the config survived it.
    const hellos: BridgeHello[] = [];
    bridge.onHello((h) => hellos.push(h));
    expect(await bridge.op({ name: "reload" })).toEqual({});
    expect(hellos.map((h) => h.reason)).toEqual(["reload"]);
    expect(bridge.hello?.config.autoAllow).toBe("nonWrites");
  });

  it("navigates the session tree through the bridge", async () => {
    server.enqueue([text("one")], [text("two")]);
    const bridge = await start();
    await bridge.ready;
    await pi?.promptAndSettle("first");
    await pi?.promptAndSettle("second");
    const entries = await pi?.request<{ entries: Array<{ id: string; type: string; message?: { role: string } }> }>({
      type: "get_entries",
    });
    const users = entries?.entries.filter((e) => e.type === "message" && e.message?.role === "user") ?? [];
    const target = users[1];
    if (!target) throw new Error("no second user message");
    const events: unknown[] = [];
    bridge.onEvent((event) => events.push(event));
    const result = await bridge.op({ name: "navigate", targetId: target.id });
    expect(result.cancelled).toBe(false);
    expect(result.editorText).toBe("second");
    expect(events).toEqual([expect.objectContaining({ name: "tree", leafId: result.leafId, editorText: "second" })]);
  });

  it("delivers gates as PendingGate and writes what was previewed", async () => {
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "old", newText: "new" }] }, { id: "call_h1" })],
      (request) => [text(`done ${toolResults(request)[0]?.text}`)],
    );
    const bridge = await start(bridgePath, { "a.txt": "old\n" });
    await bridge.ready;
    const gatePromise = nextGate(bridge);
    const run = await pi?.prompt("Edit");
    const gate = await gatePromise;
    const request: GateRequest = gate.request;
    expect(request).toMatchObject({ toolCallId: "call_h1", tool: "edit", rev: 0 });
    expect(request.preview).toMatchObject({ before: "old\n", after: "new\n" });
    expect(bridge.hasPendingGates).toBe(true);
    gate.reply({ t: "gateReply", d: "allow", expect: request.preview?.beforeHash });
    expect(gate.pending).toBe(false);
    await pi?.waitForSettled({ since: run?.mark });
    expect(fs.readFileSync(path.join(pi?.cwd ?? "", "a.txt"), "utf8")).toBe(request.preview?.after);
  });

  it("stops cleanly: denyAllPending, then abort returns", async () => {
    server.enqueue([toolCall("bash", { command: "echo stop" }, { id: "call_h2" })]);
    const bridge = await start();
    await bridge.ready;
    const gatePromise = nextGate(bridge);
    const run = await pi?.prompt("Run");
    const gate = await gatePromise;
    bridge.denyAllPending("The user stopped the run.");
    expect(gate.pending).toBe(false);
    const response = await pi?.send({ type: "abort" }, 10_000);
    expect(response?.success).toBe(true);
    await pi?.waitForSettled({ since: run?.mark });
    expect(server.requests).toHaveLength(1);
  });

  it("marks a gate gone when the run is aborted without an answer", async () => {
    server.enqueue([toolCall("bash", { command: "echo gone" }, { id: "call_h3" })]);
    const bridge = await start();
    await bridge.ready;
    const gatePromise = nextGate(bridge);
    const run = await pi?.prompt("Run");
    const gate = await gatePromise;
    let gone = false;
    gate.onGone(() => {
      gone = true;
    });
    await pi?.send({ type: "abort" }, 10_000);
    await pi?.waitForSettled({ since: run?.mark });
    expect(gone).toBe(true);
    expect(bridge.hasPendingGates).toBe(false);
  });

  it("rejects reload when the bridge does not come back, and refuses later ops", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-host-e2e-"));
    dirs.push(dir);
    const copy = path.join(dir, "bridge.mjs");
    fs.copyFileSync(bridgePath, copy);
    const bridge = await start(copy);
    await bridge.ready;
    fs.rmSync(copy);
    const error = await bridge.op({ name: "reload" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BridgeGoneError);
    expect(String(error)).toContain("No hello after reload");
    // /pia is gone now: the op is refused before anything is sent to the model.
    const before = server.requests.length;
    await expect(bridge.op({ name: "ping" })).rejects.toThrow(/not registered/);
    expect(server.requests).toHaveLength(before);
  });

  it("rejects ready when the bridge is not loaded at all", async () => {
    pi = await PiHarness.start({ baseUrl: server.baseUrl });
    host = createHostBridge(new HarnessConnection(pi), { token: TOKEN, logger: quietLogger, helloTimeoutMs: 1_500 });
    await expect(host.ready).rejects.toBeInstanceOf(BridgeGoneError);
    expect(server.requests).toHaveLength(0);
  });

  it("gets the startup hello replayed by the real launcher's connection, without a probe", async () => {
    const sandbox = createPiSandbox({ baseUrl: server.baseUrl, files: { "a.txt": "x\n" } });
    dirs.push(sandbox.root);
    // Hermetic: the sandbox environment and HOME, no login-shell capture, the pinned binary.
    const launcher = createPiLauncherWith(
      {
        getSettings: () => ({ path: piBinPath(), extraArgs: [], env: {} }),
        logger: quietLogger,
        minimumVersion: "1.0.0",
      },
      {
        processEnv: sandbox.env,
        homedir: sandbox.home,
        loadShellEnv: async () => undefined,
        knownDirs: async () => [],
      },
    );
    const connection = await launcher.launch({
      cwd: sandbox.cwd,
      noSession: true,
      extensions: [bridgePath],
      trust: "ask",
      env: { PIA_BRIDGE_TOKEN: TOKEN },
    });
    try {
      // A probe would only start after a minute: ready must come from the replayed startup hello.
      const bridge = new HostBridgeImpl(connection, {
        token: TOKEN,
        logger: quietLogger,
        helloTimeoutMs: 10_000,
        probeDelayMs: 60_000,
      });
      host = bridge;
      const hello = await bridge.ready;
      expect(hello.reason).toBe("startup");
      expect(hello.cwd).toBe(sandbox.cwd);
      // Nothing was sent before: the bridge treats this first ping as a probe and says hello once more.
      const hellos: BridgeHello[] = [];
      bridge.onHello((h) => hellos.push(h));
      expect(await bridge.op({ name: "ping" })).toEqual({ bridgeVersion: EXTENSION_VERSION });
      expect(hellos).toHaveLength(1);
      expect(hellos[0]).toEqual(hello);
    } finally {
      await connection.dispose();
    }
  });
});
