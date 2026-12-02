// The host's Pi process layer (src/host/pi) against the REAL Pi (the pinned devDependency) and the scripted
// mock model. Everything runs in a temp sandbox from test/mocks/pi-harness: the agent dir, HOME and the
// workspace are temp directories, and the launcher sees only the sandbox's hermetic environment (no login
// shell, no real ~/.pi/agent).
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiLauncherWith, PiLaunchError } from "../../src/host/pi/launcher";
import type { PiConnection, PiExitInfo, PiLauncher } from "../../src/host/ports";
import type { PiEvent, RpcExtensionUIRequest } from "../../src/shared/protocol/pi-rpc";
import { type MockOpenAIServer, startMockOpenAIServer, text, toolCall, toolResults } from "../mocks/openai-server";
import { assertNotRealPiHome, createPiSandbox, type PiSandbox, piVersion, REPO_ROOT } from "../mocks/pi-harness";

const PI_BIN = path.join(REPO_ROOT, "node_modules/.bin/pi");

/** A small extension: says hello on session_start (like the bridge does) and asks before every bash call. */
const PROBE_EXTENSION = `
export default function (pi) {
  pi.on("session_start", async (event, ctx) => {
    ctx.ui.setStatus("probe", "hello:" + event.reason);
  });
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash") return undefined;
    const choice = await ctx.ui.select("Run " + event.input.command + "?", ["Allow", "Deny"], { signal: ctx.signal });
    if (choice !== "Allow") return { block: true, reason: "Denied by the e2e test" };
    return undefined;
  });
}
`;

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

type Logged =
  | { kind: "event"; type: string; record: PiEvent }
  | { kind: "ui"; type: "extension_ui_request"; method: string; record: RpcExtensionUIRequest };

describe("host Pi launcher with the real Pi", () => {
  let server: MockOpenAIServer;
  let sandbox: PiSandbox;
  let launcher: PiLauncher;
  let probe: string;
  const connections: PiConnection[] = [];

  beforeEach(async () => {
    server = await startMockOpenAIServer();
    sandbox = createPiSandbox({ baseUrl: server.baseUrl, files: { "notes.txt": "hello\n" } });
    assertNotRealPiHome(sandbox.agentDir, "agent dir");
    assertNotRealPiHome(sandbox.home, "home");
    probe = path.join(sandbox.root, "extensions", "probe.mjs");
    fs.mkdirSync(path.dirname(probe), { recursive: true });
    fs.writeFileSync(probe, PROBE_EXTENSION);
    launcher = createPiLauncherWith(
      { getSettings: () => ({ path: PI_BIN, extraArgs: [], env: {} }), logger: silentLogger, minimumVersion: "1.0.0" },
      {
        // The hermetic sandbox environment stands in for the extension host's environment, and the login
        // shell is never consulted, so nothing from the developer's machine reaches Pi.
        processEnv: sandbox.env,
        homedir: sandbox.home,
        loadShellEnv: async () => undefined,
        knownDirs: async () => [],
      },
    );
  });

  afterEach(async () => {
    await Promise.all(connections.splice(0).map((connection) => connection.dispose()));
    await server.close();
    sandbox.cleanup();
  });

  it("finds the pinned Pi through the setting", async () => {
    expect(await launcher.locate()).toEqual({
      ok: true,
      binary: { path: PI_BIN, version: piVersion(), source: "setting" },
    });
  });

  it("streams a run, answers an extension dialog, and shuts the process down", async () => {
    server.enqueue(
      [
        text("Let me check.", { chunkSize: 4 }),
        toolCall("bash", { command: "echo pia-e2e-marker" }, { id: "call_echo" }),
      ],
      (request) => [text(`Output: ${toolResults(request)[0]?.text.trim()}`, { chunkSize: 4 })],
    );

    const connection = await launcher.launch({
      cwd: sandbox.cwd,
      noSession: true,
      extensions: [probe],
      trust: "noApprove",
    });
    connections.push(connection);

    // Subscribe right after launch(), as the session does. The hello was written before Pi answered get_state.
    const log: Logged[] = [];
    let resolveSettled: (event: PiEvent) => void = () => {};
    const settled = new Promise<PiEvent>((resolve) => {
      resolveSettled = resolve;
    });
    connection.onEvent((event) => {
      log.push({ kind: "event", type: event.type, record: event });
      if (event.type === "agent_settled") resolveSettled(event);
    });
    connection.onUiRequest((request) => {
      log.push({ kind: "ui", type: "extension_ui_request", method: request.method, record: request });
      if (request.method === "select") {
        connection.respondUi({ type: "extension_ui_response", id: request.id, value: "Allow" });
      }
    });

    const accepted = await connection.request("prompt", { message: "Run the marker command" });
    expect(accepted).toEqual({ disposition: "started" });
    await Promise.race([
      settled,
      new Promise((_, reject) => setTimeout(() => reject(new Error("no agent_settled within 30 s")), 30_000)),
    ]);

    // The startup hello arrived first, even though nobody was subscribed when Pi wrote it.
    expect(log[0]).toMatchObject({
      kind: "ui",
      method: "setStatus",
      record: { statusKey: "probe", statusText: "hello:startup" },
    });

    // Streaming: several text deltas, in order.
    const deltas = log
      .filter((entry) => entry.type === "message_update")
      .map(
        (entry) =>
          (entry.record as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent,
      )
      .filter((event) => event?.type === "text_delta")
      .map((event) => event?.delta ?? "");
    expect(deltas.length).toBeGreaterThan(4);
    expect(deltas.join("")).toBe("Let me check.Output: pia-e2e-marker");

    // Ordering: tool_execution_start → the dialog → tool_execution_end; agent_settled last.
    const index = (predicate: (entry: Logged) => boolean) => log.findIndex(predicate);
    const start = index((e) => e.type === "tool_execution_start");
    const dialog = index((e) => e.kind === "ui" && e.method === "select");
    const end = index((e) => e.type === "tool_execution_end");
    expect(start).toBeGreaterThan(-1);
    expect(dialog).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(dialog);
    expect(log[start]?.record).toMatchObject({ toolCallId: "call_echo", toolName: "bash" });
    expect(log[end]?.record).toMatchObject({ toolCallId: "call_echo", isError: false });
    expect(log.at(-1)?.type).toBe("agent_settled");
    expect(log.filter((entry) => entry.type === "agent_settled")).toHaveLength(1);

    // The approved command ran and its output reached the model.
    expect(server.requests).toHaveLength(2);
    const second = server.requests[1];
    if (!second) throw new Error("missing second request");
    expect(toolResults(second)[0]?.text).toContain("pia-e2e-marker");
    await expect(connection.request("get_state", {})).resolves.toMatchObject({ isStreaming: false });

    // Shutdown: orderly, idempotent, and the process is really gone.
    const pid = connection.pid;
    expect(pid).toEqual(expect.any(Number));
    const exits: PiExitInfo[] = [];
    connection.onExit((info) => exits.push(info));
    await Promise.all([connection.dispose(), connection.dispose()]);
    expect(exits).toEqual([expect.objectContaining({ code: 0, signal: null, expected: true })]);
    expect(connection.alive).toBe(false);
    expect(() => process.kill(pid as number, 0)).toThrow();
  });

  it("reports an exit during startup with Pi's stderr", async () => {
    const missing = path.join(sandbox.root, "does-not-exist", "bridge.mjs");
    const error = await launcher
      .launch({ cwd: sandbox.cwd, noSession: true, extensions: [missing], trust: "ask" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PiLaunchError);
    expect(error).toMatchObject({ reason: "exited", exitCode: 1, noModel: false });
    expect((error as PiLaunchError).stderrTail).toContain("does-not-exist");
  });

  it("reports an unexpected death", async () => {
    const connection = await launcher.launch({ cwd: sandbox.cwd, noSession: true, extensions: [], trust: "ask" });
    connections.push(connection);
    const exited = new Promise<PiExitInfo>((resolve) => connection.onExit(resolve));
    process.kill(connection.pid as number, "SIGKILL");
    expect(await exited).toMatchObject({ signal: "SIGKILL", expected: false });
    await expect(connection.request("get_state", {})).rejects.toThrow(/exited/);
  });
});
