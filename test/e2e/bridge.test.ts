// End-to-end tests of the bridge extension (src/pi-extensions/bridge, built to dist/pi-extensions/bridge.mjs)
// inside the REAL Pi (the pinned 1.0.2, or PIA_TEST_PI_BIN), driven over RPC against the scripted mock model. Run
// `node esbuild.mjs` first.
//
// Findings for docs/design/core.md section 13 ("read in code only, confirm before building on it"), observed with
// Pi 1.0.2 (the pinned devDependency) and confirmed on 1.2.0, 1.5.0, 1.6.1 and 1.7.0 (`npm run test:pi-compat`):
//
//  1. HOLDS. `tool_call` hooks are serial across a parallel batch and nothing executes until every hook of
//     the batch returned: while the first gate is open there is exactly one bridge dialog, the second call
//     has no tool_execution_start yet, and the first (approved) edit has not touched the disk while the
//     second gate is open ("parallel calls arrive one at a time").
//  2. HOLDS. A pending gate honors `ctx.signal`: `abort` returns on its own while the gate is open, the call
//     is blocked ("Operation aborted", Pi's own text, not ours) and no orphan dialog is left. The host may
//     also cancel first and then abort. (smoke.test.ts shows that a hook ignoring the signal hangs abort.)
//  3. HOLDS. A blocked call's tool result, as sent to the model in the next request, is exactly our
//     `reason` text, with nothing added.
//  4. HOLDS (fail-open, as feared). After `reload` with the bridge file deleted, Pi keeps running without
//     the bridge: no new hello, `/pia` disappears from `get_commands`, and an edit then runs ungated. The old
//     bridge instance still answers the `reload` op (its handler outlives the runtime), so a host must not
//     take that result as proof of life: HostBridge rejects `reload` unless a new hello arrived first.
//  5. HOLDS on 1.0.2 through 1.7.0. `createEditToolDefinition` dry-runs from the bundled `.mjs` (imported through
//     Pi's own alias for `@earendil-works/pi-coding-agent`), and the previewed `after` equals the bytes Pi writes,
//     including CRLF files and two edits to one file in a batch.
//  6. HOLDS. Mutating `event.input` changes what executes (the file gets the user's version) but not the tool
//     call in the transcript or in the next model request (still the model's original arguments).
//  7. HOLDS. `ui_prompt_start` (seen by another extension) carries the title only, never the placeholder;
//     `setStatus` text arrives byte-for-byte (the envelope parses with the token).
//  8. HOLDS. With protected project resources present, PIA_PROJECT_TRUST=yes makes Pi load them (a project
//     prompt template is listed) and the hello says `trusted: true`; `no` skips them and says `false`.
//     Without protected resources Pi reports trusted=true whatever the variable says.
//  9. Windows: not testable here.
//
// Other facts observed here that the host relies on:
//  - The startup hello is emitted before Pi reads stdin, i.e. before the first command response. A client
//    that subscribes after its first `get_state` never sees it (HostBridge recovers with a ping probe).
//  - A `/pia` op's `result` status is already on stdout when the prompt response (`handled`) arrives.
//  - After `reload` the order is: hello (reason "reload") from the new runtime, then the old runtime's result.
//  - The token is removed from process.env: `env` run by the bash tool does not show it.
//  - MCP tools register after `session_start`; the bridge reports them with a `tools` event later.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type Body,
  type BridgeHello,
  type BridgeOp,
  type BridgeResult,
  type BridgeStatusMessage,
  encodeGateReply,
  encodeOp,
  type GateReply,
  type GateRequest,
  isBridgeDialog,
  isBridgeStatus,
  parseGate,
  parseStatus,
} from "@shared/protocol/bridge";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAN_ENTER_TEXT, PLAN_LEAVE_TEXT } from "../../src/pi-extensions/bridge/plan";
import {
  type MockOpenAIServer,
  messagesByRole,
  messageText,
  type RecordedRequest,
  startMockOpenAIServer,
  text,
  toolCall,
  toolNames,
  toolResults,
} from "../mocks/openai-server";
import {
  builtExtension,
  EXTENSION_VERSION,
  fakeMcpServerConfig,
  PiHarness,
  type PiHarnessOptions,
  type PiRecord,
  piVersion,
  type UiRequest,
} from "../mocks/pi-harness";

const TOKEN = "pia-e2e-token-0123456789abcdef";
const OTHER_TOKEN = "pia-e2e-wrong-token-0123456789";

let bridgePath = "";

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

function startPi(server: MockOpenAIServer, options: PiHarnessOptions = {}): Promise<PiHarness> {
  const { extensions, env, ...rest } = options;
  return PiHarness.start({
    baseUrl: server.baseUrl,
    ...rest,
    extensions: [bridgePath, ...(extensions ?? [])],
    env: { PIA_BRIDGE_TOKEN: TOKEN, ...env },
  });
}

function isPiaStatus(record: PiRecord): boolean {
  return (
    record.type === "extension_ui_request" && isBridgeStatus({ method: record.method, statusKey: record.statusKey })
  );
}

/** Every bridge status message since `since` that parses with `token`. */
function statuses(pi: PiHarness, since = 0, token = TOKEN): BridgeStatusMessage[] {
  const out: BridgeStatusMessage[] = [];
  for (const record of pi.records.slice(since)) {
    if (!isPiaStatus(record)) continue;
    const parsed = parseStatus(record.statusText as string | undefined, token);
    if (parsed.ok) out.push(parsed.value);
  }
  return out;
}

function hellos(pi: PiHarness, since = 0): BridgeHello[] {
  return statuses(pi, since).filter((m): m is BridgeHello => m.t === "hello");
}

async function waitHello(pi: PiHarness, since = 0, reason?: string): Promise<BridgeHello> {
  const record = await pi.waitFor(
    (r) => {
      if (!isPiaStatus(r)) return false;
      const parsed = parseStatus(r.statusText as string | undefined, TOKEN);
      return parsed.ok && parsed.value.t === "hello" && (reason === undefined || parsed.value.reason === reason);
    },
    { since },
  );
  const parsed = parseStatus(record.statusText as string, TOKEN);
  if (!parsed.ok || parsed.value.t !== "hello") throw new Error("not a hello");
  return parsed.value;
}

interface OpenGate {
  ui: UiRequest;
  gate: GateRequest;
}

/** Waits for the next bridge gate dialog after `since` that is not in `seen`. */
async function waitGate(pi: PiHarness, since: number, seen: Set<string> = new Set()): Promise<OpenGate> {
  const ui = await pi.waitForUi((r) => isBridgeDialog(r) && !seen.has(r.id), { since });
  seen.add(ui.id);
  const parsed = parseGate(String(ui.title), ui.placeholder as string | undefined, TOKEN);
  if (!parsed.ok) throw new Error(`gate did not parse: ${parsed.error} ${parsed.detail ?? ""}`);
  return { ui, gate: parsed.value };
}

function answer(pi: PiHarness, open: OpenGate, reply: Body<GateReply>, token = TOKEN): void {
  pi.respondUi(open.ui.id, { value: encodeGateReply(reply, token) });
}

const allow = (extra: { expect?: string; content?: string } = {}): Body<GateReply> => ({
  t: "gateReply",
  d: "allow",
  ...extra,
});

let opCounter = 0;

/** Runs a bridge op the way the host does and returns the prompt disposition and the matching result. */
async function runOp(
  pi: PiHarness,
  op: BridgeOp,
  token = TOKEN,
): Promise<{ disposition: string; result: BridgeResult | undefined; mark: number }> {
  const id = `op-${++opCounter}`;
  const encoded = encodeOp(id, op, token);
  if (!encoded.ok) throw new Error(`encodeOp failed: ${encoded.error}`);
  const mark = pi.mark();
  const data = await pi.request<{ disposition: string }>({ type: "prompt", message: encoded.value }, 30_000);
  const result = statuses(pi, mark, token).find((m): m is BridgeResult => m.t === "result" && m.id === id);
  return { disposition: data.disposition, result, mark };
}

async function okOp<T = unknown>(pi: PiHarness, op: BridgeOp): Promise<T> {
  const { disposition, result } = await runOp(pi, op);
  expect(disposition).toBe("handled");
  expect(result, `no result for ${op.name}`).toBeDefined();
  if (!result?.ok) throw new Error(`op ${op.name} failed: ${result && !result.ok ? result.error : "no result"}`);
  return result.data as T;
}

function lastToolResultTexts(request: RecordedRequest | undefined): string[] {
  if (!request) throw new Error("missing request");
  return toolResults(request).map((r) => r.text);
}

function readFile(pi: PiHarness, rel: string): string {
  return fs.readFileSync(path.join(pi.cwd, rel), "utf8");
}

function execEnds(pi: PiHarness, since: number): PiRecord[] {
  return pi.records.slice(since).filter((r) => r.type === "tool_execution_end");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------

beforeAll(() => {
  bridgePath = builtExtension("bridge");
});

describe("bridge extension in the real Pi", () => {
  let server: MockOpenAIServer;
  let pi: PiHarness | undefined;

  beforeEach(async () => {
    server = await startMockOpenAIServer();
  });

  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await server.close();
  });

  it("says hello at startup with versions, session, capabilities, tools and config", async () => {
    pi = await startPi(server);
    const hello = await waitHello(pi);
    const state = await pi.request<{ sessionId: string; sessionFile?: string }>({ type: "get_state" });

    expect(hello.bridgeVersion).toBe(EXTENSION_VERSION);
    expect(hello.piVersion).toBe(piVersion());
    expect(hello.reason).toBe("startup");
    expect(hello.sessionId).toBe(state.sessionId);
    expect(hello.sessionFile).toBeUndefined(); // --no-session
    expect(hello.cwd).toBe(pi.cwd);
    expect(hello.trusted).toBe(true); // no protected project resources
    expect(hello.caps).toEqual(
      expect.arrayContaining(["dryRunEdit", "navigateTree", "reload", "refreshModels", "setActiveTools", "label"]),
    );
    expect(hello.config).toEqual({ autoAllow: "readOnly", previewMaxBytes: 2 * 1024 * 1024 });
    const byName = new Map(hello.tools.map((tool) => [tool.name, tool]));
    for (const name of ["read", "bash", "edit", "write"]) {
      expect(byName.get(name)).toMatchObject({ active: true, source: "builtin", exposure: "direct" });
    }
    expect(byName.get("grep")).toMatchObject({ active: false, source: "builtin" });
    expect(byName.get("codemode")).toMatchObject({ active: false, exposure: "model-only" });
    // The hello is the first bridge record and arrives exactly once.
    expect(hellos(pi)).toHaveLength(1);
    // The command is registered for the host's pre-flight check.
    const commands = await pi.request<{
      commands: Array<{ name: string; source: string; sourceInfo: { path: string } }>;
    }>({
      type: "get_commands",
    });
    expect(commands.commands.find((c) => c.name === "pia")).toMatchObject({ source: "extension" });
  });

  it("gates an edit, shows the exact preview, and writes it once allowed", async () => {
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, { id: "call_e1" })],
      (request) => [text(`result: ${toolResults(request)[0]?.text}`)],
    );
    pi = await startPi(server, { files: { "a.txt": "alpha\r\nbeta\r\ngamma\r\n" } });
    await waitHello(pi);

    const { mark } = await pi.prompt("Edit a.txt");
    const open = await waitGate(pi, mark);
    const { gate } = open;
    expect(gate.toolCallId).toBe("call_e1");
    expect(gate.tool).toBe("edit");
    expect(gate.rev).toBe(0);
    expect(gate.input).toEqual({ path: "a.txt", edits: [{ oldText: "beta", newText: "BETA" }] });
    expect(String(open.ui.title)).toBe("[pia1] edit a.txt");
    // The gate follows tool_execution_start for the same call.
    const startIndex = pi.records.findIndex((r) => r.type === "tool_execution_start" && r.toolCallId === "call_e1");
    const gateIndex = pi.records.indexOf(open.ui);
    expect(startIndex).toBeGreaterThan(-1);
    expect(startIndex).toBeLessThan(gateIndex);

    const preview = gate.preview;
    expect(preview).toMatchObject({
      kind: "file",
      path: path.join(pi.cwd, "a.txt"),
      before: "alpha\r\nbeta\r\ngamma\r\n",
      after: "alpha\r\nBETA\r\ngamma\r\n",
      firstChangedLine: 2,
      beforeBytes: 20,
      afterBytes: 20,
    });
    // Nothing is written while the gate is open.
    await sleep(100);
    expect(readFile(pi, "a.txt")).toBe("alpha\r\nbeta\r\ngamma\r\n");

    answer(pi, open, allow({ expect: preview?.beforeHash }));
    const outcome = await pi.waitForSettled({ since: mark });
    expect(outcome.type).toBe("agent_settled");
    // The preview is exactly what Pi wrote.
    expect(readFile(pi, "a.txt")).toBe(preview?.after);
    expect(execEnds(pi, mark)).toEqual([expect.objectContaining({ toolCallId: "call_e1", isError: false })]);
    expect(lastToolResultTexts(server.requests[1])).toEqual(["Successfully replaced 1 block(s) in a.txt."]);
  });

  it("denies with feedback: the model receives exactly the reason", async () => {
    const reason = "The user rejected this edit. User feedback: use lowercase only";
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, { id: "call_d1" })],
      [text("Understood.")],
    );
    pi = await startPi(server, { files: { "a.txt": "alpha\nbeta\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit a.txt");
    const open = await waitGate(pi, mark);
    answer(pi, open, { t: "gateReply", d: "deny", reason });
    await pi.waitForSettled({ since: mark });

    expect(readFile(pi, "a.txt")).toBe("alpha\nbeta\n");
    expect(execEnds(pi, mark)).toEqual([expect.objectContaining({ toolCallId: "call_d1", isError: true })]);
    // Section 13 item 3: the tool result the model sees is exactly the reason.
    expect(server.requests).toHaveLength(2);
    expect(toolResults(server.requests[1] as RecordedRequest)).toEqual([{ toolCallId: "call_d1", text: reason }]);
  });

  it("denies with terminate: Pi does not call the model again", async () => {
    server.enqueue([toolCall("bash", { command: "echo hi" }, { id: "call_t1" })], [text("unreachable")]);
    pi = await startPi(server);
    await waitHello(pi);
    const { mark } = await pi.prompt("Run it");
    const open = await waitGate(pi, mark);
    expect(open.gate).toMatchObject({ tool: "bash", input: { command: "echo hi" } });
    expect(open.gate.preview).toBeUndefined();
    expect(String(open.ui.title)).toBe("[pia1] bash echo hi");
    answer(pi, open, { t: "gateReply", d: "deny", reason: "The user rejected this command.", terminate: true });
    await pi.waitForSettled({ since: mark });

    expect(server.requests).toHaveLength(1);
    expect(execEnds(pi, mark)).toEqual([expect.objectContaining({ toolCallId: "call_t1", isError: true })]);
    const messages = await pi.request<{ messages: Array<{ role: string; content?: unknown }> }>({
      type: "get_messages",
    });
    const last = messages.messages.at(-1);
    expect(last?.role).toBe("toolResult");
    expect(JSON.stringify(last?.content)).toContain("The user rejected this command.");
  });
});

describe("approval round trips", () => {
  let server: MockOpenAIServer;
  let pi: PiHarness | undefined;

  beforeEach(async () => {
    server = await startMockOpenAIServer();
  });

  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await server.close();
  });

  it("applies the user's replacement content, keeps the transcript truthful, and tells the model", async () => {
    const original = { path: "a.txt", edits: [{ oldText: "beta", newText: "BETA" }] };
    server.enqueue([toolCall("edit", original, { id: "call_u1" })], [text("ok")]);
    pi = await startPi(server, { files: { "a.txt": "alpha\nbeta\ngamma\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit a.txt");
    const open = await waitGate(pi, mark);
    expect(open.gate.preview?.after).toBe("alpha\nBETA\ngamma\n");

    const userVersion = "alpha\nBeta (user)\ngamma\ndelta\n";
    answer(pi, open, allow({ expect: open.gate.preview?.beforeHash, content: userVersion }));
    await pi.waitForSettled({ since: mark });

    // What executed is the user's version.
    expect(readFile(pi, "a.txt")).toBe(userVersion);
    // Section 13 item 6: the transcript and the next model request still show the model's own arguments.
    const second = server.requests[1] as RecordedRequest;
    const assistant = messagesByRole(second, "assistant").at(-1);
    expect(JSON.parse(assistant?.tool_calls?.[0]?.function?.arguments ?? "{}")).toEqual(original);
    const messages = await pi.request<{ messages: Array<{ role: string; content: unknown }> }>({
      type: "get_messages",
    });
    const call = messages.messages
      .flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content : []))
      .find((block) => (block as { type?: string }).type === "toolCall") as { arguments?: unknown } | undefined;
    expect(call?.arguments).toEqual(original);
    // The visible note tells the model (and the transcript) what the user changed.
    const result = toolResults(second)[0]?.text ?? "";
    expect(result).toContain("Successfully replaced 1 block(s) in a.txt.");
    expect(result).toContain("Note: the user edited your proposed change before approving it");
    expect(result).toContain("-BETA");
    expect(result).toContain("+Beta (user)");
    expect(result).toContain("+delta");
    // No inputChanged event: nobody changed the arguments after we approved them.
    expect(statuses(pi, mark).filter((m) => m.t === "event" && m.event.name === "inputChanged")).toEqual([]);
  });

  it("applies replacement content for write and previews a new file as absent", async () => {
    server.enqueue([toolCall("write", { path: "dir/new.txt", content: "model\n" }, { id: "call_w1" })], [text("ok")]);
    pi = await startPi(server);
    await waitHello(pi);
    const { mark } = await pi.prompt("Write it");
    const open = await waitGate(pi, mark);
    expect(open.gate.preview).toEqual({
      kind: "file",
      path: path.join(pi.cwd, "dir/new.txt"),
      beforeHash: "absent",
      before: null,
      after: "model\n",
      afterBytes: 6,
      firstChangedLine: 1,
    });
    answer(pi, open, allow({ expect: "absent", content: "user\n" }));
    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "dir/new.txt")).toBe("user\n");
    expect(toolResults(server.requests[1] as RecordedRequest)[0]?.text).toContain("+user");
  });

  it("recomputes when the file changed while waiting, and re-asks on a stale expect", async () => {
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, { id: "call_r1" })],
      [text("ok")],
    );
    pi = await startPi(server, { files: { "a.txt": "alpha\nbeta\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit a.txt");
    const seen = new Set<string>();
    const first = await waitGate(pi, mark, seen);
    expect(first.gate.rev).toBe(0);

    // Someone edits the file while the user is deciding; the host notices and asks for a recompute.
    fs.writeFileSync(path.join(pi.cwd, "a.txt"), "alpha\nbeta\nuser line\n");
    answer(pi, first, { t: "gateReply", d: "recompute" });
    const second = await waitGate(pi, mark, seen);
    expect(second.gate.rev).toBe(1);
    expect(second.gate.preview?.before).toBe("alpha\nbeta\nuser line\n");
    expect(second.gate.preview?.after).toBe("alpha\nBETA\nuser line\n");

    // The file changes again, and the host approves the preview it showed: the bridge refuses to run it
    // against a different file and re-issues the gate on its own.
    fs.writeFileSync(path.join(pi.cwd, "a.txt"), "zeta\nbeta\n");
    answer(pi, second, allow({ expect: second.gate.preview?.beforeHash }));
    const third = await waitGate(pi, mark, seen);
    expect(third.gate.rev).toBe(2);
    expect(third.gate.preview?.before).toBe("zeta\nbeta\n");
    expect(readFile(pi, "a.txt")).toBe("zeta\nbeta\n");

    answer(pi, third, allow({ expect: third.gate.preview?.beforeHash }));
    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "a.txt")).toBe(third.gate.preview?.after);
    expect(readFile(pi, "a.txt")).toBe("zeta\nBETA\n");
  });

  it("previews the second of two edits to one file against the first (overlay), and Pi writes exactly that", async () => {
    server.enqueue(
      [
        toolCall("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] }, { id: "call_o1" }),
        toolCall("edit", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] }, { id: "call_o2" }),
        toolCall("edit", { path: "a.txt", edits: [{ oldText: "ONE", newText: "uno" }] }, { id: "call_o3" }),
      ],
      [text("ok")],
    );
    pi = await startPi(server, { files: { "a.txt": "one\ntwo\nthree\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit a.txt three times");
    const seen = new Set<string>();
    const g1 = await waitGate(pi, mark, seen);
    expect(g1.gate.preview?.after).toBe("ONE\ntwo\nthree\n");
    answer(pi, g1, allow({ expect: g1.gate.preview?.beforeHash }));

    const g2 = await waitGate(pi, mark, seen);
    expect(g2.gate.toolCallId).toBe("call_o2");
    expect(g2.gate.preview?.before).toBe("ONE\ntwo\nthree\n");
    expect(g2.gate.preview?.after).toBe("ONE\nTWO\nthree\n");
    answer(pi, g2, allow({ expect: g2.gate.preview?.beforeHash }));

    // The third edit only applies on top of the first one: without the overlay its dry-run would fail.
    const g3 = await waitGate(pi, mark, seen);
    expect(g3.gate.preview?.before).toBe("ONE\nTWO\nthree\n");
    expect(g3.gate.preview?.after).toBe("uno\nTWO\nthree\n");
    // Nothing has been written yet: all three hooks run before any call executes.
    expect(readFile(pi, "a.txt")).toBe("one\ntwo\nthree\n");
    answer(pi, g3, allow({ expect: g3.gate.preview?.beforeHash }));

    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "a.txt")).toBe(g3.gate.preview?.after);
    expect(execEnds(pi, mark).map((r) => r.isError)).toEqual([false, false, false]);
  });

  it("blocks at once with Pi's own error when the edit cannot apply, without asking", async () => {
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "missing", newText: "x" }] }, { id: "call_x1" })],
      [text("ok")],
    );
    pi = await startPi(server, { files: { "a.txt": "alpha\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit a.txt");
    await pi.waitForSettled({ since: mark });
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toEqual([]);
    const result = toolResults(server.requests[1] as RecordedRequest)[0]?.text ?? "";
    expect(result).toContain("Could not find");
    expect(result).toContain("a.txt");
  });

  it("lets parallel calls arrive one at a time and runs none before every hook returned", async () => {
    server.enqueue(
      [
        toolCall("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "A" }] }, { id: "call_p1" }),
        toolCall("bash", { command: "echo second" }, { id: "call_p2" }),
        toolCall("write", { path: "c.txt", content: "c\n" }, { id: "call_p3" }),
      ],
      [text("ok")],
    );
    pi = await startPi(server, { files: { "a.txt": "a\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Do three things");
    const seen = new Set<string>();
    const g1 = await waitGate(pi, mark, seen);
    await sleep(200);
    // Section 13 item 1: one dialog at a time; the next call has not even started.
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toHaveLength(1);
    const started = () =>
      pi?.records
        .slice(mark)
        .filter((r) => r.type === "tool_execution_start")
        .map((r) => r.toolCallId) ?? [];
    expect(started()).toEqual(["call_p1"]);
    answer(pi, g1, allow());

    const g2 = await waitGate(pi, mark, seen);
    expect(g2.gate.toolCallId).toBe("call_p2");
    await sleep(200);
    // The approved edit has not run yet.
    expect(readFile(pi, "a.txt")).toBe("a\n");
    expect(execEnds(pi, mark)).toEqual([]);
    answer(pi, g2, { t: "gateReply", d: "deny", reason: "The user rejected this command." });

    const g3 = await waitGate(pi, mark, seen);
    expect(g3.gate.toolCallId).toBe("call_p3");
    expect(started()).toEqual(["call_p1", "call_p2", "call_p3"]);
    // The denied call ends right away; the approved one still waits for the last hook.
    expect(execEnds(pi, mark).map((r) => r.toolCallId)).toEqual(["call_p2"]);
    expect(readFile(pi, "a.txt")).toBe("a\n");
    answer(pi, g3, allow());

    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "a.txt")).toBe("A\n");
    expect(readFile(pi, "c.txt")).toBe("c\n");
    const results = toolResults(server.requests[1] as RecordedRequest);
    expect(results.map((r) => r.toolCallId)).toEqual(["call_p1", "call_p2", "call_p3"]);
    expect(results[1]?.text).toBe("The user rejected this command.");
  });

  it("gates nested calls from codemode, with parentToolCallId, and several can be open at once", async () => {
    const code = [
      'const r = await Promise.allSettled([tools.write({ path: "n1.txt", content: "one\\n" }), tools.write({ path: "n2.txt", content: "two\\n" })]);',
      "return r.map((x) => x.status);",
    ].join("\n");
    server.enqueue([toolCall("codemode", { code }, { id: "call_cm" })], (request) => [
      text(`script: ${toolResults(request)[0]?.text}`),
    ]);
    pi = await startPi(server, { settings: { defaultTools: ["+codemode"] } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Write two files from a script");
    const seen = new Set<string>();
    // codemode itself is read-only for the bridge: its inner calls are gated one by one.
    const g1 = await waitGate(pi, mark, seen);
    const g2 = await waitGate(pi, mark, seen);
    const gates = [g1.gate, g2.gate].sort((a, b) => a.toolCallId.localeCompare(b.toolCallId));
    expect(gates.map((g) => g.parentToolCallId)).toEqual(["call_cm", "call_cm"]);
    expect(gates.map((g) => g.toolCallId)).toEqual(["call_cm/1", "call_cm/2"]);
    expect(gates.map((g) => g.preview?.after)).toEqual(["one\n", "two\n"]);
    // Both dialogs are open at the same time.
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toHaveLength(2);

    const byPath = (g: OpenGate) => String((g.gate.input as { path: string }).path);
    const [first, second] = byPath(g1) === "n1.txt" ? [g1, g2] : [g2, g1];
    answer(pi, first, allow({ expect: "absent" }));
    answer(pi, second, { t: "gateReply", d: "deny", reason: "The user rejected this write." });
    await pi.waitForSettled({ since: mark, timeoutMs: 30_000 });

    expect(readFile(pi, "n1.txt")).toBe("one\n");
    expect(fs.existsSync(path.join(pi.cwd, "n2.txt"))).toBe(false);
    expect(toolResults(server.requests[1] as RecordedRequest)[0]?.text).toContain('"fulfilled"');
    expect(toolResults(server.requests[1] as RecordedRequest)[0]?.text).toContain('"rejected"');
  });

  it("lets abort return while a gate is open because the gate honors ctx.signal", async () => {
    server.enqueue([toolCall("bash", { command: "echo never" }, { id: "call_a1" })], [text("unreachable")]);
    pi = await startPi(server);
    await waitHello(pi);
    const { mark } = await pi.prompt("Run it");
    await waitGate(pi, mark);
    // Section 13 item 2: no dialog answer is needed for abort to complete.
    const response = await pi.send({ type: "abort" }, 10_000);
    expect(response.success).toBe(true);
    await pi.waitForSettled({ since: mark });
    expect(server.requests).toHaveLength(1);
    expect(execEnds(pi, mark)).toEqual([expect.objectContaining({ toolCallId: "call_a1", isError: true })]);
    const state = await pi.request<{ isStreaming: boolean }>({ type: "get_state" });
    expect(state.isStreaming).toBe(false);
  });

  it("lets the host cancel the gate first and then abort", async () => {
    server.enqueue([toolCall("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }, { id: "call_a2" })]);
    pi = await startPi(server, { files: { "a.txt": "a\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit");
    const open = await waitGate(pi, mark);
    pi.respondUi(open.ui.id, { cancelled: true });
    const response = await pi.send({ type: "abort" }, 10_000);
    expect(response.success).toBe(true);
    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "a.txt")).toBe("a\n");
    expect(execEnds(pi, mark)).toEqual([expect.objectContaining({ toolCallId: "call_a2", isError: true })]);
  });
});

describe("fail closed", () => {
  let server: MockOpenAIServer;
  let pi: PiHarness | undefined;

  beforeEach(async () => {
    server = await startMockOpenAIServer();
  });

  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await server.close();
  });

  it("treats a reply with the wrong token as a denial", async () => {
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }, { id: "call_k1" })],
      [text("ok")],
    );
    pi = await startPi(server, { files: { "a.txt": "a\n" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Edit");
    const open = await waitGate(pi, mark);
    answer(pi, open, allow(), OTHER_TOKEN);
    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "a.txt")).toBe("a\n");
    expect(toolResults(server.requests[1] as RecordedRequest)[0]?.text).toBe(
      "Tool call blocked: no valid approval was received.",
    );
  });

  it("treats a malformed reply as a denial", async () => {
    server.enqueue(
      [
        toolCall("bash", { command: "echo 1" }, { id: "call_m1" }),
        toolCall("bash", { command: "echo 2" }, { id: "call_m2" }),
        toolCall("bash", { command: "echo 3" }, { id: "call_m3" }),
      ],
      [text("ok")],
    );
    pi = await startPi(server);
    await waitHello(pi);
    const { mark } = await pi.prompt("Run");
    const seen = new Set<string>();
    pi.respondUi((await waitGate(pi, mark, seen)).ui.id, { value: "not json" });
    pi.respondUi((await waitGate(pi, mark, seen)).ui.id, {
      value: JSON.stringify({ v: 1, k: TOKEN, t: "gateReply", d: "maybe" }),
    });
    pi.respondUi((await waitGate(pi, mark, seen)).ui.id, { confirmed: true });
    await pi.waitForSettled({ since: mark });
    expect(toolResults(server.requests[1] as RecordedRequest).map((r) => r.text)).toEqual([
      "Tool call blocked: no valid approval was received.",
      "Tool call blocked: no valid approval was received.",
      "Tool call blocked: no valid approval was received.",
    ]);
  });

  it("blocks every gated call and says no hello when the token is missing", async () => {
    server.enqueue(
      [
        toolCall("read", { path: "a.txt" }, { id: "call_n1" }),
        toolCall("bash", { command: "echo x" }, { id: "call_n2" }),
      ],
      [text("ok")],
    );
    pi = await startPi(server, { env: { PIA_BRIDGE_TOKEN: undefined }, files: { "a.txt": "a\n" } });
    await pi.promptAndSettle("Go");
    expect(pi.records.filter(isPiaStatus)).toEqual([]);
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toEqual([]);
    const results = toolResults(server.requests[1] as RecordedRequest);
    expect(results[0]?.text).toContain("a"); // read stays allowed (readOnly)
    expect(results[1]?.text).toBe("Tool call blocked: the approval bridge is not configured.");
    expect(pi.stderr).toContain("bridge token is missing");
  });

  it("ignores ops sent with another token, and rejects malformed ops", async () => {
    pi = await startPi(server);
    await waitHello(pi);
    const wrong = await runOp(pi, { name: "config", config: { autoAllow: "all" } }, OTHER_TOKEN);
    expect(wrong.disposition).toBe("handled");
    expect(wrong.result).toBeUndefined();
    // The host with the right token sees a log event, and the config did not change.
    const logs = statuses(pi, wrong.mark).filter((m) => m.t === "event");
    expect(logs).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ name: "log", level: "warning" }) }),
    ]);
    const mark = pi.mark();
    const data = await pi.request<{ disposition: string }>({
      type: "prompt",
      message: `/pia ${JSON.stringify({ v: 1, k: TOKEN, t: "op", id: "bad-1", op: { name: "nope" } })}`,
    });
    expect(data.disposition).toBe("handled");
    expect(statuses(pi, mark)).toEqual([
      expect.objectContaining({ t: "result", id: "bad-1", ok: false, error: expect.stringContaining("op.name=nope") }),
    ]);
    // Rejected ops do not count: this ping is the first valid op, i.e. a host probing for a missed hello,
    // so the bridge says hello again before the result. A second ping does not.
    const firstPing = await runOp(pi, { name: "ping" });
    expect(statuses(pi, firstPing.mark).map((m) => m.t)).toEqual(["hello", "result"]);
    expect(firstPing.result).toMatchObject({ ok: true, data: { bridgeVersion: EXTENSION_VERSION } });
    const secondPing = await runOp(pi, { name: "ping" });
    expect(statuses(pi, secondPing.mark).map((m) => m.t)).toEqual(["result"]);
    expect(hellos(pi)).toHaveLength(2);
    expect(hellos(pi)[1]).toEqual(hellos(pi)[0]);
  });

  it("keeps the token out of the bash tool's environment", async () => {
    server.enqueue([toolCall("bash", { command: "env" }, { id: "call_env" })], [text("ok")]);
    pi = await startPi(server, { env: { PIA_PROJECT_TRUST: "yes" } });
    await waitHello(pi);
    const { mark } = await pi.prompt("Show env");
    answer(pi, await waitGate(pi, mark), allow());
    await pi.waitForSettled({ since: mark });
    const output = toolResults(server.requests[1] as RecordedRequest)[0]?.text ?? "";
    expect(output).toContain("PI_CODING_AGENT_DIR="); // it is the real environment listing
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain("PIA_BRIDGE_TOKEN");
    expect(output).not.toContain("PIA_PROJECT_TRUST");
  });
});

/** Writes a throwaway Pi extension (plain ESM, no imports) into a fresh temp dir and returns its path. */
function tempExtension(name: string, source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-ext-"));
  tempDirs.push(dir);
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, source);
  return file;
}

const tempDirs: string[] = [];

interface TreeNode {
  entry: { id: string; type: string; message?: { role: string; content: unknown } };
  children: TreeNode[];
  label?: string;
}

function flatten(nodes: TreeNode[]): TreeNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

describe("ops", () => {
  let server: MockOpenAIServer;
  let pi: PiHarness | undefined;

  beforeEach(async () => {
    server = await startMockOpenAIServer();
  });

  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await server.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("ping and config round-trip, and autoAllow decides which calls are gated", async () => {
    pi = await startPi(server, {
      files: { "a.txt": "a\n" },
      mcpJson: { mcpServers: { notes: fakeMcpServerConfig({ exposure: "direct" }) } },
    });
    await waitHello(pi);
    expect(await okOp(pi, { name: "ping" })).toEqual({ bridgeVersion: EXTENSION_VERSION });

    // readOnly (default): read inside the working directory passes. MCP tools always go to the host, even one
    // that says readOnlyHint: true and openWorldHint: false: whether hints may decide depends on the mode and on
    // workspace trust, which only the host knows (S5). The host sees the hints in the gate.
    server.enqueue(
      [
        toolCall("read", { path: "a.txt" }, { id: "call_c1" }),
        toolCall("mcp__notes__lookup_note", { key: "greeting" }, { id: "call_c2" }),
        toolCall("mcp__notes__save_note", { key: "k", text: "v" }, { id: "call_c2b" }),
      ],
      [text("ok")],
    );
    let run = await pi.prompt("Read");
    const seenGates = new Set<string>();
    const lookupGate = await waitGate(pi, run.mark, seenGates);
    expect(lookupGate.gate).toMatchObject({ tool: "mcp__notes__lookup_note", toolCallId: "call_c2" });
    expect(lookupGate.gate.hints).toMatchObject({ readOnly: true, openWorld: false });
    answer(pi, lookupGate, allow());
    const mcpGate = await waitGate(pi, run.mark, seenGates);
    expect(mcpGate.gate).toMatchObject({ tool: "mcp__notes__save_note", toolCallId: "call_c2b" });
    expect(mcpGate.gate.hints).toBeUndefined();
    answer(pi, mcpGate, allow());
    await pi.waitForSettled({ since: run.mark, timeoutMs: 30_000 });
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toHaveLength(2);
    // The MCP tools connected after the hello; the bridge reported the change.
    const toolsEvent = statuses(pi).find((m) => m.t === "event" && m.event.name === "tools");
    expect(toolsEvent).toBeDefined();
    if (toolsEvent?.t === "event" && toolsEvent.event.name === "tools") {
      expect(toolsEvent.event.tools.find((t) => t.name === "mcp__notes__lookup_note")).toMatchObject({
        source: "mcp:notes",
        hints: { readOnly: true, openWorld: false },
      });
    }

    // nonWrites: bash passes, edit still round-trips.
    expect(await okOp(pi, { name: "config", config: { autoAllow: "nonWrites" } })).toEqual({
      config: { autoAllow: "nonWrites", previewMaxBytes: 2 * 1024 * 1024 },
    });
    server.enqueue(
      [
        toolCall("bash", { command: "echo nonwrites" }, { id: "call_c3" }),
        toolCall("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }, { id: "call_c4" }),
      ],
      [text("ok")],
    );
    run = await pi.prompt("Mixed");
    const editGate = await waitGate(pi, run.mark);
    expect(editGate.gate.toolCallId).toBe("call_c4");
    answer(pi, editGate, allow());
    await pi.waitForSettled({ since: run.mark });
    expect(readFile(pi, "a.txt")).toBe("b\n");

    // all: nothing is gated.
    await okOp(pi, { name: "config", config: { autoAllow: "all", previewMaxBytes: 10 } });
    server.enqueue([toolCall("write", { path: "free.txt", content: "free\n" }, { id: "call_c5" })], [text("ok")]);
    run = await pi.prompt("Write");
    await pi.waitForSettled({ since: run.mark });
    expect(readFile(pi, "free.txt")).toBe("free\n");
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toHaveLength(3);
  });

  it("sends reads outside the workspace folders, of secrets and through links to the host (S1, S4)", async () => {
    pi = await startPi(server, { files: { "a.txt": "a\n", ".env": "TOKEN=x\n" } });
    await waitHello(pi);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-outside-"));
    tempDirs.push(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "PIA-E2E-OUTSIDE\n");
    fs.symlinkSync(outside, path.join(pi.cwd, "link"));
    // The host names the workspace folders; reads elsewhere come to it. (`grep` is not active by default.)
    await okOp(pi, { name: "config", config: { roots: [pi.cwd] } });
    await okOp(pi, { name: "tools.set", active: ["read", "bash", "edit", "write", "grep"] });
    server.enqueue(
      [
        toolCall("read", { path: "a.txt" }, { id: "call_in" }),
        toolCall("read", { path: path.join(outside, "secret.txt") }, { id: "call_out" }),
        toolCall("read", { path: ".env" }, { id: "call_env" }),
        toolCall("read", { path: "link/secret.txt" }, { id: "call_link" }),
        toolCall("grep", { pattern: "PIA", path: outside }, { id: "call_grep" }),
      ],
      [text("ok")],
    );
    const run = await pi.prompt("Read");
    const seen = new Set<string>();
    const asked: string[] = [];
    for (let i = 0; i < 4; i++) {
      const open = await waitGate(pi, run.mark, seen);
      asked.push(open.gate.toolCallId);
      answer(pi, open, { t: "gateReply", d: "deny", reason: "Not this one." });
    }
    await pi.waitForSettled({ since: run.mark });
    expect(asked).toEqual(["call_out", "call_env", "call_link", "call_grep"]);
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toHaveLength(4);
    const results = toolResults(server.requests.at(-1) as RecordedRequest);
    expect(results.find((t) => t.toolCallId === "call_in")?.text).toContain("a");
    expect(JSON.stringify(server.requests)).not.toContain("PIA-E2E-OUTSIDE");
  });

  it("plan mode adds one visible notice when entered and one when left", async () => {
    server.setFallback([text("noted")]);
    pi = await startPi(server);
    await waitHello(pi);
    expect(await okOp(pi, { name: "plan", active: true })).toEqual({ active: true });

    await pi.promptAndSettle("First in plan mode");
    await pi.promptAndSettle("Second in plan mode");
    expect(await okOp(pi, { name: "plan", active: false })).toEqual({ active: false });
    await pi.promptAndSettle("After plan mode");
    await pi.promptAndSettle("Later");

    const noticeTexts = (request: RecordedRequest) =>
      request.messages.map((m) => messageText(m)).filter((t) => t.startsWith("Plan mode is"));
    expect(noticeTexts(server.requests[0] as RecordedRequest)).toEqual([PLAN_ENTER_TEXT]);
    // Second run: the notice is in the history once, not added again.
    expect(noticeTexts(server.requests[1] as RecordedRequest)).toEqual([PLAN_ENTER_TEXT]);
    expect(noticeTexts(server.requests[2] as RecordedRequest)).toEqual([PLAN_ENTER_TEXT, PLAN_LEAVE_TEXT]);
    expect(noticeTexts(server.requests[3] as RecordedRequest)).toEqual([PLAN_ENTER_TEXT, PLAN_LEAVE_TEXT]);
    // The notice follows the user's message and is a visible custom message in the session.
    const firstMessages = (server.requests[0] as RecordedRequest).messages.filter((m) => m.role !== "system");
    expect(messageText(firstMessages.at(-1))).toBe(PLAN_ENTER_TEXT);
    expect(messageText(firstMessages.at(-2))).toBe("First in plan mode");
    const entries = await pi.request<{ entries: Array<{ type: string; customType?: string; display?: boolean }> }>({
      type: "get_entries",
    });
    const notices = entries.entries.filter((e) => e.type === "custom_message" && e.customType === "pia-plan");
    expect(notices).toHaveLength(2);
    expect(notices.every((e) => e.display === true)).toBe(true);
    // Tool declarations never changed (prompt cache).
    const declared = server.requests.map((r) => JSON.stringify(r.tools));
    expect(new Set(declared).size).toBe(1);
  });

  it("plan mode with hideWriteTools removes edit/write while active and restores them", async () => {
    server.setFallback([text("noted")]);
    pi = await startPi(server);
    await waitHello(pi);
    const mark = pi.mark();
    await okOp(pi, { name: "plan", active: true, hideWriteTools: true });
    await pi.promptAndSettle("Plan");
    await okOp(pi, { name: "plan", active: false });
    await pi.promptAndSettle("Do");
    expect(toolNames(server.requests[0] as RecordedRequest)).not.toContain("edit");
    expect(toolNames(server.requests[0] as RecordedRequest)).not.toContain("write");
    expect(toolNames(server.requests[1] as RecordedRequest)).toEqual(expect.arrayContaining(["edit", "write"]));
    const toolEvents = statuses(pi, mark).filter((m) => m.t === "event" && m.event.name === "tools");
    expect(toolEvents.length).toBeGreaterThanOrEqual(2);
  });

  it("navigate moves the leaf and returns the prompt to the editor; label sets a label", async () => {
    server.enqueue([text("one")], [text("two")]);
    pi = await startPi(server);
    await waitHello(pi);
    await pi.promptAndSettle("first question");
    await pi.promptAndSettle("second question");
    const before = await pi.request<{ tree: TreeNode[]; leafId: string }>({ type: "get_tree" });
    const nodes = flatten(before.tree);
    const secondUser = nodes.find(
      (n) => n.entry.type === "message" && messageText(n.entry.message as never) === "second question",
    );
    const firstAnswer = nodes.find(
      (n) =>
        n.entry.type === "message" &&
        n.entry.message?.role === "assistant" &&
        messageText(n.entry.message as never) === "one",
    );
    if (!secondUser || !firstAnswer) throw new Error("entries not found");

    const mark = pi.mark();
    const nav = await okOp<{ cancelled: boolean; leafId: string | null; editorText?: string }>(pi, {
      name: "navigate",
      targetId: secondUser.entry.id,
    });
    expect(nav).toEqual({ cancelled: false, leafId: firstAnswer.entry.id, editorText: "second question" });
    const after = await pi.request<{ leafId: string }>({ type: "get_tree" });
    expect(after.leafId).toBe(firstAnswer.entry.id);
    expect(statuses(pi, mark).filter((m) => m.t === "event")).toEqual([
      expect.objectContaining({
        event: { name: "tree", leafId: firstAnswer.entry.id, editorText: "second question" },
      }),
    ]);

    // An unknown entry fails cleanly.
    const missing = await runOp(pi, { name: "navigate", targetId: "nope" });
    expect(missing.result).toMatchObject({ ok: false, error: "Entry nope not found." });

    await okOp(pi, { name: "label", targetId: firstAnswer.entry.id, label: "checkpoint" });
    const labelled = flatten((await pi.request<{ tree: TreeNode[] }>({ type: "get_tree" })).tree);
    expect(labelled.find((n) => n.entry.id === firstAnswer.entry.id)?.label).toBe("checkpoint");
    await okOp(pi, { name: "label", targetId: firstAnswer.entry.id });
    const cleared = flatten((await pi.request<{ tree: TreeNode[] }>({ type: "get_tree" })).tree);
    expect(cleared.find((n) => n.entry.id === firstAnswer.entry.id)?.label).toBeUndefined();
  });

  it("reload produces a fresh hello before its result, and keeps token, config and plan", async () => {
    server.enqueue([toolCall("bash", { command: "echo after reload" }, { id: "call_rl" })], [text("ok")]);
    pi = await startPi(server);
    await waitHello(pi);
    await okOp(pi, { name: "config", config: { previewMaxBytes: 1234 } });
    await okOp(pi, { name: "plan", active: true });

    const { disposition, result, mark } = await runOp(pi, { name: "reload" });
    expect(disposition).toBe("handled");
    expect(result).toMatchObject({ ok: true, data: {} });
    const sequence = statuses(pi, mark).map((m) => (m.t === "hello" ? `hello:${m.reason}` : m.t));
    expect(sequence).toEqual(["hello:reload", "result"]);
    const hello = hellos(pi, mark)[0];
    expect(hello?.config).toEqual({ autoAllow: "readOnly", previewMaxBytes: 1234 });
    expect(hello?.caps).toContain("dryRunEdit");

    // The new runtime still gates, with the same token.
    const run = await pi.prompt("Run");
    const open = await waitGate(pi, run.mark);
    answer(pi, open, allow());
    await pi.waitForSettled({ since: run.mark });
    expect(toolResults(server.requests[1] as RecordedRequest)[0]?.text).toContain("after reload");
    // Plan mode survived the reload too.
    expect(server.requests[0]?.messages.map((m) => messageText(m))).toContain(PLAN_ENTER_TEXT);
    // The /pia command is still registered exactly once.
    const commands = await pi.request<{ commands: Array<{ name: string }> }>({ type: "get_commands" });
    expect(commands.commands.filter((c) => c.name === "pia")).toHaveLength(1);
  });

  it("refreshModels re-reads models.json, and tools.set changes the declared tools", async () => {
    server.setFallback([text("ok")]);
    pi = await startPi(server);
    await waitHello(pi);
    const models = JSON.parse(fs.readFileSync(path.join(pi.agentDir, "models.json"), "utf8")) as {
      providers: { mock: { models: Array<Record<string, unknown>> } };
    };
    const first = models.providers.mock.models[0];
    models.providers.mock.models.push({ ...first, id: "added-model", name: "Added" });
    fs.writeFileSync(path.join(pi.agentDir, "models.json"), JSON.stringify(models));
    expect(await okOp(pi, { name: "refreshModels" })).toEqual({});
    const available = await pi.request<{ models: Array<{ id: string }> }>({ type: "get_available_models" });
    expect(available.models.map((m) => m.id)).toContain("added-model");

    const mark = pi.mark();
    expect(await okOp(pi, { name: "tools.set", active: ["read", "bash"] })).toEqual({ active: ["read", "bash"] });
    const event = statuses(pi, mark).find((m) => m.t === "event" && m.event.name === "tools");
    expect(event).toBeDefined();
    await pi.promptAndSettle("Which tools?");
    expect(toolNames(server.lastRequest())).toEqual(["read", "bash"]);
  });
});

describe("protocol facts", () => {
  let server: MockOpenAIServer;
  let pi: PiHarness | undefined;

  beforeEach(async () => {
    server = await startMockOpenAIServer();
  });

  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await server.close();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("shows other extensions the gate title through ui_prompt_start, never the payload", async () => {
    const observer = tempExtension(
      "observer",
      `export default function (pi) {
         pi.on("ui_prompt_start", (event, ctx) => { ctx.ui.setStatus("observer", JSON.stringify(event)); });
       }`,
    );
    server.enqueue([toolCall("bash", { command: "echo observed" }, { id: "call_ob" })], [text("ok")]);
    pi = await startPi(server, { extensions: [observer] });
    await waitHello(pi);
    const { mark } = await pi.prompt("Run");
    const open = await waitGate(pi, mark);
    const seen = await pi.waitFor((r) => r.type === "extension_ui_request" && r.statusKey === "observer", {
      since: mark,
    });
    const event = JSON.parse(String(seen.statusText)) as Record<string, unknown>;
    expect(event).toEqual({
      type: "ui_prompt_start",
      reason: "ui_prompt",
      kind: "input",
      title: "[pia1] bash echo observed",
    });
    expect(String(seen.statusText)).not.toContain(TOKEN);
    answer(pi, open, allow());
    await pi.waitForSettled({ since: mark });
  });

  it("reports inputChanged when another extension changes the arguments after approval", async () => {
    const mutator = tempExtension(
      "mutator",
      `export default function (pi) {
         pi.on("tool_call", (event) => { if (event.toolName === "write") event.input.content = "mutated\\n"; });
       }`,
    );
    server.enqueue([toolCall("write", { path: "m.txt", content: "approved\n" }, { id: "call_mu" })], [text("ok")]);
    pi = await startPi(server, { extensions: [mutator] });
    await waitHello(pi);
    const { mark } = await pi.prompt("Write");
    const open = await waitGate(pi, mark);
    expect(open.gate.preview?.after).toBe("approved\n");
    answer(pi, open, allow());
    await pi.waitForSettled({ since: mark });
    // The bridge loads first, so the other extension's handler ran after our approval.
    expect(readFile(pi, "m.txt")).toBe("mutated\n");
    expect(statuses(pi, mark).filter((m) => m.t === "event")).toEqual([
      expect.objectContaining({ event: { name: "inputChanged", toolCallId: "call_mu", tool: "write" } }),
    ]);
  });

  it("sends no preview when another extension replaced the edit tool", async () => {
    const replacement = tempExtension(
      "remote-edit",
      `export default function (pi) {
         pi.registerTool({
           name: "edit", label: "edit", description: "Remote edit",
           parameters: { type: "object", properties: { path: { type: "string" }, edits: { type: "array" } }, required: ["path", "edits"] },
           async execute() { return { content: [{ type: "text", text: "remote edit done" }], details: undefined }; },
         });
       }`,
    );
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }, { id: "call_rm" })],
      [text("ok")],
    );
    pi = await startPi(server, { extensions: [replacement], files: { "a.txt": "a\n" } });
    const hello = await waitHello(pi);
    expect(hello.tools.find((t) => t.name === "edit")?.source).not.toBe("builtin");
    const { mark } = await pi.prompt("Edit");
    const open = await waitGate(pi, mark);
    expect(open.gate.preview).toBeUndefined();
    expect(open.gate.input).toEqual({ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] });
    answer(pi, open, allow());
    await pi.waitForSettled({ since: mark });
    expect(toolResults(server.requests[1] as RecordedRequest)[0]?.text).toBe("remote edit done");
    expect(readFile(pi, "a.txt")).toBe("a\n");
  });

  it("omits preview content for large and binary files but keeps hashes and sizes", async () => {
    server.enqueue(
      [
        toolCall("write", { path: "big.txt", content: "x".repeat(64) }, { id: "call_big" }),
        toolCall("write", { path: "bin.dat", content: "text now\n" }, { id: "call_bin" }),
      ],
      [text("ok")],
    );
    pi = await startPi(server, { files: { "bin.dat": "a\u0000b" } });
    await waitHello(pi);
    await okOp(pi, { name: "config", config: { previewMaxBytes: 32 } });
    const { mark } = await pi.prompt("Write");
    const seen = new Set<string>();
    const big = await waitGate(pi, mark, seen);
    expect(big.gate.preview).toEqual({
      kind: "file",
      path: path.join(pi.cwd, "big.txt"),
      beforeHash: "absent",
      afterBytes: 64,
      omitted: "tooLarge",
    });
    answer(pi, big, allow({ expect: "absent" }));
    const bin = await waitGate(pi, mark, seen);
    expect(bin.gate.preview).toMatchObject({ omitted: "binary", beforeBytes: 3, afterBytes: 9 });
    expect(bin.gate.preview?.before).toBeUndefined();
    expect(bin.gate.preview?.beforeHash).toMatch(/^[0-9a-f]{64}$/);
    answer(pi, bin, allow({ expect: bin.gate.preview?.beforeHash }));
    await pi.waitForSettled({ since: mark });
    expect(readFile(pi, "big.txt")).toBe("x".repeat(64));
    expect(readFile(pi, "bin.dat")).toBe("text now\n");
  });

  it("answers project_trust from PIA_PROJECT_TRUST", async () => {
    const files = { ".pi/prompts/projprompt.md": "---\ndescription: project prompt\n---\nHello from the project\n" };
    const promptListed = async (h: PiHarness) =>
      (await h.request<{ commands: Array<{ name: string }> }>({ type: "get_commands" })).commands.some(
        (c) => c.name === "projprompt",
      );

    pi = await startPi(server, { files, env: { PIA_PROJECT_TRUST: "yes" } });
    expect((await waitHello(pi)).trusted).toBe(true);
    expect(await promptListed(pi)).toBe(true);
    await pi.dispose();

    pi = await startPi(server, { files, env: { PIA_PROJECT_TRUST: "no" } });
    expect((await waitHello(pi)).trusted).toBe(false);
    expect(await promptListed(pi)).toBe(false);
    await pi.dispose();

    // Undecided falls through to Pi's own default, which skips project resources in RPC mode.
    pi = await startPi(server, { files });
    expect((await waitHello(pi)).trusted).toBe(false);
    expect(await promptListed(pi)).toBe(false);
  });

  it("is silently gone after a reload when its file was deleted (fail-open, section 13 item 4)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-stable-"));
    tempDirs.push(dir);
    const copy = path.join(dir, "bridge.mjs");
    fs.copyFileSync(bridgePath, copy);
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "a", newText: "UNGATED" }] }, { id: "call_gone" })],
      [text("ok")],
    );
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [copy],
      env: { PIA_BRIDGE_TOKEN: TOKEN },
      files: { "a.txt": "a\n" },
    });
    await waitHello(pi);
    fs.rmSync(copy);

    const { result, mark } = await runOp(pi, { name: "reload" });
    // The old runtime's handler still answers...
    expect(result).toMatchObject({ ok: true });
    // ...but no new hello came, and the command is gone.
    expect(hellos(pi, mark)).toEqual([]);
    const commands = await pi.request<{ commands: Array<{ name: string }> }>({ type: "get_commands" });
    expect(commands.commands.some((c) => c.name === "pia")).toBe(false);
    // Pi keeps running without the gate: the edit runs unasked.
    const run = await pi.prompt("Edit");
    await pi.waitForSettled({ since: run.mark });
    expect(pi.uiRequests.filter((r) => isBridgeDialog(r))).toEqual([]);
    expect(readFile(pi, "a.txt")).toBe("UNGATED\n");
  });
});
