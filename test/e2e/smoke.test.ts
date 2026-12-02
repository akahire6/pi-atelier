// Smoke test of the LLM-free test foundation: the REAL Pi binary driven over RPC against the scripted
// mock model. If this file passes, the harness and the mock speak Pi's dialect correctly.
//
// It also pins down event-ordering facts that the host and the bridge rely on. Observed with Pi 1.0.2 and
// the openai-completions API (run with DEBUG_SMOKE=1 and --silent=false to print the sequences):
//
//  1. Plain turn:  agent_start, turn_start, [message_start/end(system) on the first turn of a session],
//     message_start/end(user), message_start(assistant), message_update…, message_end(assistant),
//     turn_end, agent_end, agent_settled.
//  2. Block `*_end` events are deferred: thinking_end / text_end / toolcall_end all arrive together when the
//     model stream ends, in block order. `thinking_end` does NOT arrive when the text starts.
//  3. Tool call without hooks: message_end(assistant) → tool_execution_start for every call (in call order)
//     → tool_execution_end (in completion order, not call order) → message_start/end(toolResult) in call
//     order → turn_end (carrying all results) → turn_start for the next model request.
//  4. With a `tool_call` hook: for each call in order, tool_execution_start is emitted and THEN its hook runs.
//     Hooks are strictly serial: the next call's tool_execution_start appears only after the previous hook
//     returned. No approved call executes until every hook of the batch has returned; a blocked call gets
//     its tool_execution_end (isError: true) as soon as its own hook returns.
//  5. A dialog request (`extension_ui_request`) carries no toolCallId; it always follows the
//     tool_execution_start of the call it belongs to, and at most one hook dialog is open at a time.
//  6. RPC commands (get_state, …) are answered while a hook waits on a dialog. `abort` is NOT answered until
//     the hook returns: cancel pending dialogs before (or together with) sending `abort`.
//  7. Auto-retry after a provider error: message_start/end(assistant, error) → turn_end → agent_end
//     {willRetry: true} → auto_retry_start → entry_appended → agent_start → turn_start → … →
//     message_end(assistant) → auto_retry_end {success} → turn_end → agent_end → agent_settled (once).
//  8. A direct-exposure MCP tool behaves like a built-in tool: declared as mcp__<server>__<tool>,
//     tool_execution_start/end with that name.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  finish,
  httpError,
  lastUserText,
  type MockOpenAIServer,
  messagesByRole,
  startMockOpenAIServer,
  text,
  thinking,
  toolCall,
  toolNames,
  toolResults,
  usage,
} from "../mocks/openai-server";
import {
  collectText,
  collectThinking,
  createPiSandbox,
  fakeMcpServerConfig,
  PiHarness,
  type PiRecord,
  REPO_ROOT,
  recordTypes,
  runPiCli,
} from "../mocks/pi-harness";

const DEBUG = process.env.DEBUG_SMOKE === "1";

function dump(label: string, records: PiRecord[]): void {
  if (!DEBUG) return;
  const lines = records.map((record) => {
    if (record.type === "message_update") {
      const event = record.assistantMessageEvent as { type?: string } | undefined;
      return `message_update:${event?.type}`;
    }
    if (record.type.startsWith("tool_execution"))
      return `${record.type}(${String(record.toolName)}#${String(record.toolCallId)})`;
    if (record.type === "message_start" || record.type === "message_end") {
      const message = record.message as { role?: string } | undefined;
      return `${record.type}[${message?.role}]`;
    }
    return record.type;
  });
  console.log(`\n== ${label} ==\n${lines.join("\n")}`);
}

/** Collapses consecutive duplicates (many `message_update`s become one). */
function collapsed(types: string[]): string[] {
  return types.filter((type, index) => type !== types[index - 1]);
}

describe("real Pi against the mock model", () => {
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

  it("streams a text answer and settles", async () => {
    server.enqueue([text("Hello from the mock model.", { chunkSize: 6 }), finish("stop")]);
    pi = await PiHarness.start({ baseUrl: server.baseUrl });

    const outcome = await pi.promptAndSettle("Say hello");
    dump("text", outcome.records);

    expect(outcome.data).toEqual({ disposition: "started" });
    expect(outcome.text).toBe("Hello from the mock model.");
    // Several deltas arrived, not one blob.
    const deltas = outcome.records.filter(
      (record) => (record.assistantMessageEvent as { type?: string } | undefined)?.type === "text_delta",
    );
    expect(deltas.length).toBeGreaterThan(1);

    // The mock saw exactly one request, carrying the user's text and Pi's built-in tools.
    expect(server.requests).toHaveLength(1);
    const request = server.lastRequest();
    expect(lastUserText(request)).toBe("Say hello");
    expect(messagesByRole(request, "system").length).toBeGreaterThan(0);
    expect(messagesByRole(request, "developer")).toHaveLength(0); // compat.supportsDeveloperRole = false
    expect(toolNames(request)).toEqual(expect.arrayContaining(["read", "bash", "edit", "write"]));
    expect(request.body.stream).toBe(true);
    expect(request.body.stream_options).toEqual({ include_usage: true });

    // Observed order of a plain turn (Pi 1.0.2):
    //   agent_start, turn_start, message_start[system], message_end[system] (first turn only),
    //   message_start[user], message_end[user], message_start[assistant], message_update…,
    //   message_end[assistant], turn_end, agent_end, agent_settled
    const types = collapsed(recordTypes(outcome.records));
    expect(recordTypes(outcome.records).slice(0, 4)).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
    ]);
    const firstMessage = outcome.records.find((record) => record.type === "message_start");
    expect((firstMessage?.message as { role?: string } | undefined)?.role).toBe("system");
    expect(types[0]).toBe("agent_start");
    expect(types.at(-1)).toBe("agent_settled");
    expect(types.indexOf("agent_end")).toBeGreaterThan(types.indexOf("turn_end"));
    expect(types.filter((type) => type === "agent_settled")).toHaveLength(1);
    expect(pi.invalidLines).toEqual([]);
  });

  it("separates thinking from text and reports usage", async () => {
    server.enqueue([
      thinking("Let me think about this carefully.", { chunkSize: 8 }),
      text("The answer is 42."),
      usage({ prompt_tokens: 1234, completion_tokens: 56 }),
    ]);
    pi = await PiHarness.start({ baseUrl: server.baseUrl, model: { reasoning: true } });

    const outcome = await pi.promptAndSettle("What is the answer?");
    dump("thinking", outcome.records);

    expect(collectThinking(outcome.records)).toBe("Let me think about this carefully.");
    expect(outcome.text).toBe("The answer is 42.");

    const events = outcome.records
      .filter((record) => record.type === "message_update")
      .map((record) => (record.assistantMessageEvent as { type: string }).type);
    expect(events.indexOf("thinking_start")).toBeLessThan(events.indexOf("text_start"));
    // Observed (Pi 1.0.2, openai-completions): a block's `*_end` event is NOT emitted when the next block
    // starts. All `*_end` events (thinking_end, text_end, toolcall_end) arrive together when the stream ends,
    // in block order. A UI must not wait for `thinking_end` to know that thinking is over: the first
    // `text_start` / `toolcall_start` is the signal.
    expect(events.indexOf("thinking_end")).toBeGreaterThan(events.lastIndexOf("text_delta"));
    expect(events.indexOf("thinking_end")).toBeLessThan(events.indexOf("text_end"));

    const stats = await pi.request<{ tokens: { input: number; output: number } }>({ type: "get_session_stats" });
    expect(stats.tokens.input).toBe(1234);
    expect(stats.tokens.output).toBe(56);
  });

  it("executes a tool call and sends the result back to the model", async () => {
    server.enqueue(
      [text("I will read the file."), toolCall("read", { path: "notes.txt" }, { id: "call_read_1", fragmentSize: 5 })],
      (request) => {
        const results = toolResults(request);
        return [text(`The file says: ${results[0]?.text.trim()}`)];
      },
    );
    pi = await PiHarness.start({ baseUrl: server.baseUrl, files: { "notes.txt": "pi atelier smoke marker\n" } });

    const outcome = await pi.promptAndSettle("Read notes.txt");
    dump("tool", outcome.records);

    // Two model requests: the second one carries the assistant tool call and the tool result.
    expect(server.requests).toHaveLength(2);
    const second = server.requests[1];
    if (!second) throw new Error("missing second request");
    const results = toolResults(second);
    expect(results).toHaveLength(1);
    expect(results[0]?.toolCallId).toBe("call_read_1");
    expect(results[0]?.text).toContain("pi atelier smoke marker");
    const assistant = messagesByRole(second, "assistant").at(-1);
    expect(assistant?.tool_calls?.[0]?.function?.name).toBe("read");
    expect(JSON.parse(assistant?.tool_calls?.[0]?.function?.arguments ?? "{}")).toEqual({ path: "notes.txt" });
    expect(outcome.text).toBe("I will read the file.The file says: pi atelier smoke marker");

    // Tool arguments are streamed: toolcall_start, toolcall_delta…, toolcall_end.
    const events = outcome.records
      .filter((record) => record.type === "message_update")
      .map((record) => (record.assistantMessageEvent as { type: string }).type);
    expect(events).toContain("toolcall_start");
    expect(events.filter((type) => type === "toolcall_delta").length).toBeGreaterThan(1);
    expect(events).toContain("toolcall_end");

    // Observed order around a tool call (Pi 1.0.2):
    //   message_end[assistant] -> tool_execution_start -> tool_execution_end -> message_start[toolResult]
    //   -> message_end[toolResult] -> turn_end -> turn_start (next model call) … -> agent_end -> agent_settled
    const start = outcome.records.find((record) => record.type === "tool_execution_start");
    const end = outcome.records.find((record) => record.type === "tool_execution_end");
    expect(start).toMatchObject({ toolCallId: "call_read_1", toolName: "read", args: { path: "notes.txt" } });
    expect(end).toMatchObject({ toolCallId: "call_read_1", toolName: "read", isError: false });
    const types = recordTypes(outcome.records);
    const firstAssistantEnd = outcome.records.findIndex(
      (record) => record.type === "message_end" && (record.message as { role?: string }).role === "assistant",
    );
    expect(firstAssistantEnd).toBeGreaterThan(-1);
    expect(types.indexOf("tool_execution_start")).toBeGreaterThan(firstAssistantEnd);
    expect(types.indexOf("tool_execution_end")).toBeGreaterThan(types.indexOf("tool_execution_start"));
    expect(types.indexOf("turn_end")).toBeGreaterThan(types.indexOf("tool_execution_end"));
    expect(types.filter((type) => type === "turn_start")).toHaveLength(2);
    expect(types.filter((type) => type === "agent_settled")).toHaveLength(1);
  });

  it("runs two parallel tool calls from one assistant message", async () => {
    server.enqueue(
      [toolCall("read", { path: "a.txt" }, { id: "call_a" }), toolCall("read", { path: "b.txt" }, { id: "call_b" })],
      [text("Both read.")],
    );
    pi = await PiHarness.start({ baseUrl: server.baseUrl, files: { "a.txt": "alpha\n", "b.txt": "bravo\n" } });

    const outcome = await pi.promptAndSettle("Read both files");
    dump("parallel", outcome.records);

    const second = server.requests[1];
    if (!second) throw new Error("missing second request");
    const results = toolResults(second);
    expect(results.map((result) => result.toolCallId)).toEqual(["call_a", "call_b"]);
    expect(results[0]?.text).toContain("alpha");
    expect(results[1]?.text).toContain("bravo");

    // Observed (Pi 1.0.2): both tool_execution_start records are emitted before either tool_execution_end.
    const exec = outcome.records.filter((record) => record.type.startsWith("tool_execution_"));
    const order = exec
      .filter((record) => record.type !== "tool_execution_update")
      .map((record) => `${record.type}:${String(record.toolCallId)}`);
    expect(order.slice(0, 2)).toEqual(["tool_execution_start:call_a", "tool_execution_start:call_b"]);
    expect(order.slice(2).sort()).toEqual(["tool_execution_end:call_a", "tool_execution_end:call_b"]);
    // One turn_end carries both results.
    const turnEnd = outcome.records.find((record) => record.type === "turn_end");
    expect(turnEnd?.toolResults).toHaveLength(2);
    expect(outcome.text).toBe("Both read.");
  });

  it("shows where a tool_call hook sits in the event order (official permission-gate example)", async () => {
    // permission-gate.ts asks `ctx.ui.select(…, ["Yes", "No"])` from a `tool_call` hook for dangerous bash
    // commands. Both calls below are answered "No", so nothing is ever executed.
    const gate = path.join(
      REPO_ROOT,
      "node_modules/@earendil-works/pi-coding-agent/examples/extensions/permission-gate.ts",
    );
    server.enqueue(
      [
        toolCall("bash", { command: "rm -rf ./__never_created_a__" }, { id: "call_a" }),
        toolCall("bash", { command: "rm -rf ./__never_created_b__" }, { id: "call_b" }),
      ],
      [text("Understood, nothing was removed.")],
    );
    pi = await PiHarness.start({ baseUrl: server.baseUrl, extensions: [gate] });

    const { mark } = await pi.prompt("Clean up");
    const first = await pi.waitForUi((request) => request.method === "select", { since: mark });
    expect(String(first.title)).toContain("__never_created_a__");
    expect(first.options).toEqual(["Yes", "No"]);

    // Give Pi a moment: if hooks ran concurrently, the second dialog would show up now.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const beforeAnswer = pi.records.slice(mark);
    dump("hook: while the first dialog is open", beforeAnswer);

    // Observed (Pi 1.0.2):
    //  * `tool_execution_start` precedes the hook's dialog, so a UI already knows toolCallId and args when the
    //    approval request arrives (the request itself carries no toolCallId).
    //  * Hooks run one at a time, in call order: while the first dialog is open, the second call has neither
    //    started nor asked.
    const startA = beforeAnswer.findIndex(
      (record) => record.type === "tool_execution_start" && record.toolCallId === "call_a",
    );
    const uiA = beforeAnswer.findIndex(
      (record) => record.type === "extension_ui_request" && record.method === "select",
    );
    expect(startA).toBeGreaterThan(-1);
    expect(startA).toBeLessThan(uiA);
    expect(
      beforeAnswer.filter((record) => record.type === "extension_ui_request" && record.method === "select"),
    ).toHaveLength(1);
    expect(beforeAnswer.some((record) => record.type === "tool_execution_end")).toBe(false);
    const startedBeforeAnswer = beforeAnswer
      .filter((record) => record.type === "tool_execution_start")
      .map((record) => record.toolCallId);

    // Commands are still served while a dialog is pending.
    const state = await pi.request<{ isStreaming: boolean }>({ type: "get_state" });
    expect(state.isStreaming).toBe(true);

    pi.respondUi(first.id, { value: "No" });
    const second = await pi.waitForUi((request) => request.method === "select" && request.id !== first.id, {
      since: mark,
    });
    expect(String(second.title)).toContain("__never_created_b__");
    pi.respondUi(second.id, { value: "No" });
    await pi.waitForSettled({ since: mark });

    const records = pi.records.slice(mark);
    dump("hook: full run", records);
    if (DEBUG) console.log("tool_execution_start before first answer:", startedBeforeAnswer);

    // A blocked call still gets a tool_execution_end, flagged as an error, and the reason reaches the model.
    const ends = records.filter((record) => record.type === "tool_execution_end");
    expect(ends).toHaveLength(2);
    for (const end of ends) expect(end.isError).toBe(true);
    const secondRequest = server.requests[1];
    if (!secondRequest) throw new Error("missing second request");
    const results = toolResults(secondRequest);
    expect(results.map((result) => result.toolCallId)).toEqual(["call_a", "call_b"]);
    for (const result of results) expect(result.text).toContain("Blocked by user");
    expect(collectText(records)).toBe("Understood, nothing was removed.");
  });

  it("shows when an approved call runs relative to the other hooks of its batch", async () => {
    const gate = path.join(
      REPO_ROOT,
      "node_modules/@earendil-works/pi-coding-agent/examples/extensions/permission-gate.ts",
    );
    server.enqueue(
      [
        // Both commands only touch directories that this test creates inside the temp workspace.
        toolCall("bash", { command: "rm -rf ./scratch_a" }, { id: "call_a" }),
        toolCall("bash", { command: "rm -rf ./scratch_b" }, { id: "call_b" }),
      ],
      [text("Done.")],
    );
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [gate],
      files: { "scratch_a/keep.txt": "a", "scratch_b/keep.txt": "b" },
    });
    const exists = (name: string) => fs.existsSync(path.join(pi?.cwd ?? "", name));

    const { mark } = await pi.prompt("Clean up");
    const first = await pi.waitForUi((request) => request.method === "select", { since: mark });
    pi.respondUi(first.id, { value: "Yes" });
    const second = await pi.waitForUi((request) => request.method === "select" && request.id !== first.id, {
      since: mark,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Observed (Pi 1.0.2): approving the first call does NOT run it yet. Pi first runs the hook of every
    // call in the assistant message (one after another); only then do the approved calls execute.
    // So while the second dialog is open, the first command has not touched the disk.
    const whileSecondOpen = pi.records.slice(mark);
    dump("batch: while the second dialog is open", whileSecondOpen);
    expect(exists("scratch_a")).toBe(true);
    expect(whileSecondOpen.some((record) => record.type === "tool_execution_end")).toBe(false);
    expect(
      whileSecondOpen.filter((record) => record.type === "tool_execution_start").map((record) => record.toolCallId),
    ).toEqual(["call_a", "call_b"]);

    pi.respondUi(second.id, { value: "No" });
    await pi.waitForSettled({ since: mark });
    dump("batch: full run", pi.records.slice(mark));

    expect(exists("scratch_a")).toBe(false); // approved, executed
    expect(exists("scratch_b")).toBe(true); // refused, untouched
    const ends = pi.records.slice(mark).filter((record) => record.type === "tool_execution_end");
    expect(ends.find((record) => record.toolCallId === "call_a")).toMatchObject({ isError: false });
    expect(ends.find((record) => record.toolCallId === "call_b")).toMatchObject({ isError: true });
  });

  it("shows how abort interacts with a dialog that a hook is waiting on", async () => {
    const gate = path.join(
      REPO_ROOT,
      "node_modules/@earendil-works/pi-coding-agent/examples/extensions/permission-gate.ts",
    );
    server.enqueue(
      [toolCall("bash", { command: "rm -rf ./__never_created__" }, { id: "call_a" })],
      [text("unreachable")],
    );
    pi = await PiHarness.start({ baseUrl: server.baseUrl, extensions: [gate] });

    const { mark } = await pi.prompt("Clean up");
    const dialog = await pi.waitForUi((request) => request.method === "select", { since: mark });

    // permission-gate calls ctx.ui.select() without passing ctx.signal, like most third-party extensions.
    let abortAnswered = false;
    const abort = pi.send({ type: "abort" }, 20_000).then((response) => {
      abortAnswered = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 400));

    // Observed (Pi 1.0.2): `abort` does not answer while a hook is still waiting for its dialog, because
    // abort waits for the run to become idle and the hook never returns. A host must therefore cancel every
    // pending dialog first (or together with) sending `abort`.
    expect(abortAnswered).toBe(false);

    pi.respondUi(dialog.id, { cancelled: true });
    const response = await abort;
    expect(response.success).toBe(true);
    await pi.waitForSettled({ since: mark });

    const records = pi.records.slice(mark);
    dump("abort with pending dialog", records);
    // The cancelled dialog makes permission-gate block the call; the model is not asked again.
    expect(server.requests).toHaveLength(1);
    const end = records.find((record) => record.type === "tool_execution_end");
    expect(end).toMatchObject({ toolCallId: "call_a", isError: true });
    expect(recordTypes(records).at(-1)).toBe("agent_settled");
    const state = await pi.request<{ isStreaming: boolean }>({ type: "get_state" });
    expect(state.isStreaming).toBe(false);
  });

  it("connects Pi's built-in MCP client to the fake MCP server", async () => {
    const sandbox = createPiSandbox({
      baseUrl: server.baseUrl,
      mcpJson: { mcpServers: { notes: fakeMcpServerConfig({ exposure: "direct" }) } },
    });
    try {
      const result = await runPiCli(sandbox, ["mcp", "list", "--json"]);
      if (DEBUG) console.log("pi mcp list --json:", result.code, result.stdout, result.stderr);
      expect(result.code).toBe(0);
      const listing = JSON.parse(result.stdout) as {
        servers: Array<{ name: string; state: string; tools: string[]; exposure: string; transport: string }>;
        errors: string[];
      };
      expect(listing.errors).toEqual([]);
      expect(listing.servers).toHaveLength(1);
      expect(listing.servers[0]).toMatchObject({ name: "notes", state: "connected", exposure: "direct" });
      expect(listing.servers[0]?.tools).toEqual(["lookup_note", "save_note"]);
    } finally {
      sandbox.cleanup();
    }
  });

  it("lets the model call a direct-exposure MCP tool end to end", async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-mcp-log-"));
    const logFile = path.join(logDir, "calls.jsonl");
    try {
      server.enqueue([toolCall("mcp__notes__lookup_note", { key: "greeting" }, { id: "call_mcp" })], (request) => [
        text(`Note: ${toolResults(request)[0]?.text}`),
      ]);
      pi = await PiHarness.start({
        baseUrl: server.baseUrl,
        mcpJson: { mcpServers: { notes: fakeMcpServerConfig({ exposure: "direct", env: { FAKE_MCP_LOG: logFile } }) } },
      });

      const outcome = await pi.promptAndSettle("Look up the greeting note", { timeoutMs: 30_000 });
      dump("mcp", outcome.records);

      // Direct exposure: the MCP tool is declared to the model as mcp__<server>__<tool>.
      const first = server.requests[0];
      if (!first) throw new Error("missing first request");
      expect(toolNames(first)).toEqual(expect.arrayContaining(["mcp__notes__lookup_note", "mcp__notes__save_note"]));
      expect(outcome.text).toBe("Note: hello from fake-mcp");
      const calls = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string; params?: { name?: string } });
      expect(calls.map((call) => call.method)).toEqual(
        expect.arrayContaining(["initialize", "tools/list", "tools/call"]),
      );
      expect(calls.find((call) => call.method === "tools/call")?.params?.name).toBe("lookup_note");
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("retries after an HTTP 500 and then succeeds", async () => {
    server.enqueue(
      [httpError(500, { error: { message: "mock overload", type: "server_error" } })],
      [text("Recovered.")],
    );
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      // Keep the backoff short so the test stays fast.
      settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 50 } },
    });

    const outcome = await pi.promptAndSettle("Try it", { timeoutMs: 30_000 });
    dump("retry", outcome.records);

    expect(server.requests).toHaveLength(2);
    const types = recordTypes(outcome.records);
    expect(types).toContain("auto_retry_start");
    expect(types).toContain("auto_retry_end");
    const retryStart = outcome.records.find((record) => record.type === "auto_retry_start");
    expect(retryStart).toMatchObject({ attempt: 1 });
    const retryEnd = outcome.records.find((record) => record.type === "auto_retry_end");
    expect(retryEnd).toMatchObject({ success: true });
    // agent_end is emitted for the failed run too (willRetry: true); agent_settled only once, at the very end.
    const agentEnds = outcome.records.filter((record) => record.type === "agent_end");
    expect(agentEnds.length).toBeGreaterThanOrEqual(2);
    expect(agentEnds[0]).toMatchObject({ willRetry: true });
    expect(types.filter((type) => type === "agent_settled")).toHaveLength(1);
    expect(types.at(-1)).toBe("agent_settled");
    expect(outcome.text).toBe("Recovered.");
  });
});
