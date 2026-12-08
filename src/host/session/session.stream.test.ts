import type { AssistantRowVM, ToolBlockVM, ToolCallVM, UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assistantMessage,
  ev,
  messageEnd,
  messageStart,
  streamThinking,
  streamToolCall,
  toolEnd,
  toolResultMessage,
  toolStart,
  update,
  usage,
  userMessage,
} from "./testing/events";
import { createHarness, type Harness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

function tools(row: unknown): ToolCallVM[] {
  return ((row as AssistantRowVM).blocks ?? []).filter((b): b is ToolBlockVM => b.kind === "tool").map((b) => b.call);
}

async function userTurn(h: Harness, text: string, id = "u1"): Promise<void> {
  await h.intent({ kind: "send", text, delivery: "auto" });
  h.emit(ev.agentStart(), ev.turnStart());
  const user = userMessage(`${text} (expanded)`, Date.now());
  h.emit(messageStart(user), messageEnd(user));
  h.persist(id, user);
}

describe("streaming", () => {
  it("reassembles thinking and text, reports the phases and local-LLM figures, then reconciles entry ids", async () => {
    const h = await createHarness();
    await userTurn(h, "Explain refreshToken()");
    expect(h.prompts()).toEqual([{ message: "Explain refreshToken()" }]);
    expect(h.snap.run).toMatchObject({ phase: "connecting", startedAt: expect.any(Number) });
    const user = h.lastRow("user") as UserRowVM;
    expect(user).toMatchObject({
      text: "Explain refreshToken()",
      sentText: "Explain refreshToken() (expanded)",
      via: "prompt",
    });

    await vi.advanceTimersByTimeAsync(1500); // prompt evaluation on a local model
    const final = assistantMessage(
      [
        { type: "thinking", thinking: "It reads the cached token." },
        { type: "text", text: "`refreshToken()` does **not** refresh." },
      ],
      { timestamp: Date.now(), usage: usage(1480, 40) },
    );
    h.emit(messageStart(final));
    expect(h.snap.run.phase).toBe("promptEval");
    h.emit(...streamThinking(0, "It reads the cached token."));
    expect(h.snap.run.phase).toBe("thinking");
    expect(h.snap.run.ttftMs).toBeGreaterThanOrEqual(1500);
    await vi.advanceTimersByTimeAsync(800);
    h.emit(update({ type: "text_start", contentIndex: 1 }));
    // Thinking is over when the next block starts, even though thinking_end comes only at the very end.
    const streaming = h.lastRow("assistant") as AssistantRowVM;
    expect(streaming.blocks[0]).toMatchObject({ kind: "thinking", done: true, ms: 800, estTokens: 7 });
    h.emit(update({ type: "text_delta", contentIndex: 1, delta: "`refreshToken()` does " }));
    expect(h.snap.run.phase).toBe("generating");
    await vi.advanceTimersByTimeAsync(1000);
    h.emit(update({ type: "text_delta", contentIndex: 1, delta: "**not** refresh." }));
    await h.settle(); // a batch goes out mid-stream
    h.emit(
      update({ type: "thinking_end", contentIndex: 0, content: "It reads the cached token." }),
      update({ type: "text_end", contentIndex: 1, content: "`refreshToken()` does **not** refresh." }),
      messageEnd(final),
    );
    h.persist("a1", final);
    h.emit(ev.turnEnd(final), ev.agentEnd(), ev.settled());
    await h.settle();

    const row = h.lastRow("assistant") as AssistantRowVM;
    expect(row).toMatchObject({
      entryId: "a1",
      status: "stop",
      usage: { input: 1480, output: 40 },
      model: { provider: "local", id: "qwen" },
      blocks: [
        { kind: "thinking", text: "It reads the cached token.", done: true },
        { kind: "text", text: "`refreshToken()` does **not** refresh.", done: true },
      ],
    });
    expect(row.perf?.ttftMs).toBeGreaterThanOrEqual(1500);
    expect(row.perf?.tokPerSec).toBeGreaterThan(0);
    expect(row.perf?.estimated).toBeUndefined();
    expect((h.lastRow("user") as UserRowVM).entryId).toBe("u1");
    expect(h.snap.run).toMatchObject({ phase: "idle", ttftMs: row.perf?.ttftMs, tokPerSec: row.perf?.tokPerSec });
    expect(h.snap.run.startedAt).toBeUndefined();
    expect(h.snap.session?.leafId).toBe("a1");
    expect(h.session.busy).toBe(false);
    h.expectMirrored();
  });

  it("replaces buffered text with the authoritative content and estimates speed without usage", async () => {
    const h = await createHarness();
    await userTurn(h, "hi");
    const final = assistantMessage([{ type: "text", text: "Hello, world." }], { timestamp: Date.now() });
    h.emit(
      messageStart(final),
      update({ type: "text_start", contentIndex: 0 }),
      update({ type: "text_delta", contentIndex: 0, delta: "Helo" }),
    );
    await vi.advanceTimersByTimeAsync(2000);
    h.emit(update({ type: "text_end", contentIndex: 0, content: "Hello, world." }), messageEnd(final));
    h.emit(ev.turnEnd(final), ev.agentEnd(), ev.settled());
    await h.settle();
    const row = h.lastRow("assistant") as AssistantRowVM;
    expect(row.blocks).toEqual([{ kind: "text", text: "Hello, world.", done: true }]);
    expect(row.perf?.estimated).toBe(true);
    expect(h.snap.run.perfEstimated).toBe(true);
    h.expectMirrored();
  });

  it("shows the stall hint when nothing arrives for 30 s", async () => {
    const h = await createHarness();
    await userTurn(h, "hi");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.snap.run.stalledSince).toBeDefined();
    h.emit(messageStart(assistantMessage([], { timestamp: Date.now() })));
    expect(h.snap.run.stalledSince).toBeUndefined();
    h.expectMirrored();
  });

  it("marks an unreachable local server and clears it after a good answer", async () => {
    const h = await createHarness();
    await userTurn(h, "hi");
    const failed = assistantMessage([], {
      stopReason: "error",
      errorMessage: "connect ECONNREFUSED 127.0.0.1:8080",
      timestamp: Date.now(),
    });
    h.emit(messageStart(failed), messageEnd(failed), ev.turnEnd(failed), ev.agentEnd(), ev.settled());
    await h.settle();
    expect(h.lastRow("assistant")).toMatchObject({ status: "error", error: "connect ECONNREFUSED 127.0.0.1:8080" });
    expect(h.snap.onboarding).toEqual({
      kind: "serverDown",
      provider: "local",
      model: "qwen3-coder-30b",
      baseUrl: "http://127.0.0.1:8080/v1",
      detail: "connect ECONNREFUSED 127.0.0.1:8080",
    });
    expect(h.snap.model?.health).toBe("down");
    h.emit(ev.agentStart(), ev.turnStart());
    h.assistant([{ type: "text", text: "back" }]);
    h.emit(ev.agentEnd(), ev.settled());
    await h.settle();
    expect(h.snap.onboarding).toBeUndefined();
    expect(h.snap.model?.health).toBe("ok");
    h.expectMirrored();
  });

  it("retries automatically: countdown, dimmed failed attempt, one settle", async () => {
    const h = await createHarness();
    await userTurn(h, "List exports");
    const failed = assistantMessage([], {
      stopReason: "error",
      errorMessage: "503 Service Unavailable: Loading model",
      timestamp: Date.now(),
    });
    h.emit(messageStart(failed), messageEnd(failed));
    h.persist("a1", failed);
    h.emit(ev.turnEnd(failed), ev.agentEnd(true));
    h.emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 4000,
      errorMessage: "503 Service Unavailable: Loading model",
    });
    const edit = {
      type: "context_edit",
      id: "x1",
      parentId: "a1",
      timestamp: "2026-12-02T05:00:01.000Z",
      targetId: "a1",
      replacement: null,
    };
    h.persistEntry(edit as never);
    h.emit({ type: "entry_appended", entry: edit } as never);
    await h.settle();
    expect(h.snap.run).toMatchObject({
      phase: "retryWait",
      retry: { kind: "request", attempt: 1, maxAttempts: 3, error: "503 Service Unavailable: Loading model" },
    });
    expect(h.lastRow("assistant")).toMatchObject({ entryId: "a1", status: "error", inContext: false });
    expect(h.session.busy).toBe(true);

    await vi.advanceTimersByTimeAsync(4000);
    h.emit(ev.agentStart(), ev.turnStart());
    expect(h.snap.run.phase).toBe("connecting");
    expect(h.snap.run.retry).toBeUndefined();
    const ok = h.assistant([{ type: "text", text: "getToken, refresh" }]);
    h.emit({ type: "auto_retry_end", success: true, attempt: 1 }, ev.turnEnd(ok), ev.agentEnd(), ev.settled());
    await h.settle();
    expect(
      h
        .rows()
        .filter((r) => r.kind === "assistant")
        .map((r) => (r as AssistantRowVM).status),
    ).toEqual(["error", "stop"]);
    expect(h.snap.run.phase).toBe("idle");
    h.expectMirrored();
  });

  it("delivers steering and follow-up messages through the queue and edits a queued item", async () => {
    const h = await createHarness();
    await userTurn(h, "Rename getToken");
    h.emit(messageStart(assistantMessage([], { timestamp: Date.now() })));
    const steer = await h.intent({ kind: "send", text: "Also update the tsts", delivery: "auto" });
    expect(steer).toEqual({ ok: true, data: { disposition: "started" } });
    expect(h.prompts().at(-1)).toEqual({ message: "Also update the tsts", streamingBehavior: "steer" });
    h.emit(ev.queue(["Also update the tsts"], []));
    await h.intent({ kind: "send", text: "Then write the PR text", delivery: "followUp" });
    expect(h.prompts().at(-1)).toEqual({ message: "Then write the PR text", streamingBehavior: "followUp" });
    h.emit(ev.queue(["Also update the tsts"], ["Then write the PR text"]));
    await h.settle();
    const q1 = h.snap.queue.steering[0];
    expect(h.snap.queue).toEqual({
      steering: [{ id: q1?.id, text: "Also update the tsts", images: [] }],
      followUp: [{ id: expect.any(String), text: "Then write the PR text", images: [] }],
    });

    h.conn.on("clear_queue", () => ({ steering: ["Also update the tsts"], followUp: ["Then write the PR text"] }));
    const edited = await h.intent({ kind: "queue.edit", id: q1?.id ?? "", text: "Also update the tests" });
    expect(edited).toEqual({ ok: true, data: null });
    expect(h.prompts().slice(-2)).toEqual([
      { message: "Also update the tests", streamingBehavior: "steer" },
      { message: "Then write the PR text", streamingBehavior: "followUp" },
    ]);
    h.emit(ev.queue(["Also update the tests"], ["Then write the PR text"]));
    // Pi takes the steering message out of the queue, then starts it as a user message.
    h.emit(ev.queue([], ["Then write the PR text"]));
    const steerMsg = userMessage("Also update the tests", Date.now());
    h.emit(messageStart(steerMsg), messageEnd(steerMsg));
    await h.settle();
    expect(h.lastRow("user")).toMatchObject({ text: "Also update the tests", via: "steer" });
    expect(h.snap.queue.steering).toEqual([]);
    const fq = h.snap.queue.followUp[0]?.id ?? "";
    h.conn.on("clear_queue", () => ({ steering: [], followUp: ["Then write the PR text"] }));
    expect(await h.intent({ kind: "queue.remove", id: fq })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "queue.remove", id: "nope" })).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    h.expectMirrored();
  });

  it("runs user shell commands with live output and matches their entry", async () => {
    const h = await createHarness();
    let finish: (value: { output: string; exitCode: number; cancelled: boolean; truncated: boolean }) => void =
      () => {};
    h.conn.on("bash", () => new Promise((resolve) => (finish = resolve)));
    const pending = h.session.handleIntent({ kind: "bash", command: "git status --short", excludeFromContext: true });
    await vi.advanceTimersByTimeAsync(10);
    const row = h.lastRow("userBash");
    expect(row).toMatchObject({ command: "git status --short", running: true, excluded: true, tail: "" });
    expect(h.session.busy).toBe(true);
    h.emit({ type: "bash_execution_update", delta: " M src/auth.ts\n" });
    h.emit({ type: "bash_execution_update", delta: "?? src/cache.ts\n" });
    await h.settle();
    expect(h.lastRow("userBash")).toMatchObject({ tail: " M src/auth.ts\n?? src/cache.ts\n" });
    expect(await h.intent({ kind: "bash", command: "ls", excludeFromContext: false })).toMatchObject({
      ok: false,
      error: { code: "busy" },
    });
    h.persist("b1", {
      role: "bashExecution",
      command: "git status --short",
      output: " M src/auth.ts\n?? src/cache.ts\n",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext: true,
      timestamp: Date.now(),
    } as never);
    finish({ output: " M src/auth.ts\n?? src/cache.ts\n", exitCode: 0, cancelled: false, truncated: false });
    expect(await pending).toEqual({ ok: true, data: null });
    await h.settle();
    const done = h.lastRow("userBash");
    expect(done).toMatchObject({
      running: false,
      exitCode: 0,
      entryId: "b1",
      body: { inline: [{ t: "text", text: " M src/auth.ts\n?? src/cache.ts\n" }] },
    });
    expect(done && "tail" in done).toBe(false);
    h.expectMirrored();
  });
});

describe("tool calls", () => {
  it("streams partial arguments into titles and a provisional diff, then the gate's exact diff and the result", async () => {
    const file = "export async function refreshToken() {\n  const t = getToken();\n  return t;\n}\n";
    const h = await createHarness({ files: { "/work/app/src/auth.ts": file } });
    await userTurn(h, "Fix it");
    const args = {
      path: "src/auth.ts",
      edits: [{ oldText: "  const t = getToken();", newText: "  const t = await refresh();\n  cache.set(t);" }],
    };
    const json = JSON.stringify(args);
    const final = assistantMessage([{ type: "toolCall", id: "t1", name: "edit", arguments: args }], {
      stopReason: "toolUse",
      timestamp: Date.now(),
    });
    h.emit(messageStart(final));
    const deltas = streamToolCall(0, "t1", "edit", json, 8);
    h.emit(...deltas.slice(0, 4));
    let call = tools(h.lastRow("assistant"))[0];
    expect(call).toMatchObject({
      id: "t1",
      kind: "edit",
      phase: "args",
      title: "src/auth.ts",
      file: { path: "src/auth.ts", abs: "/work/app/src/auth.ts" },
    });
    expect(call?.argsText).toBe(json.slice(0, 24));
    await vi.advanceTimersByTimeAsync(300);
    h.emit(...deltas.slice(4));
    await h.settle();
    call = tools(h.lastRow("assistant"))[0];
    expect(call?.argsText).toBe(json);
    expect(call?.preview).toMatchObject({
      t: "diff",
      final: false,
      diff: { path: "src/auth.ts", added: 2, removed: 1 },
    });
    h.emit(update({ type: "toolcall_end", contentIndex: 0, toolCall: final.content[0] }), messageEnd(final));
    call = tools(h.lastRow("assistant"))[0];
    expect(call).toMatchObject({ phase: "pending", args });
    expect(h.lastRow("assistant")).toMatchObject({ status: "toolUse" });

    h.emit(toolStart("t1", "edit", args));
    expect(tools(h.lastRow("assistant"))[0]?.phase).toBe("running");
    expect(h.snap.run.phase).toBe("tool");
    const after = file.replace("  const t = getToken();", "  const t = await refresh();\n  cache.set(t);");
    const gate = h.bridge.gate({
      toolCallId: "t1",
      tool: "edit",
      input: args,
      preview: { kind: "file", path: "/work/app/src/auth.ts", beforeHash: "h1", before: file, after },
    });
    await h.settle();
    const approval = h.snap.approvals[0];
    expect(approval).toMatchObject({
      kind: "edit",
      toolCallId: "t1",
      toolName: "edit",
      title: "src/auth.ts",
      summary: "+2 −1",
      reasons: ["mode"],
      batch: { index: 1, count: 1 },
      canEdit: false,
      rev: 0,
      suggestedRules: [
        { scope: "session", tool: "edit", pattern: "src/**", match: "glob" },
        { scope: "session", tool: "edit", pattern: "src/auth.ts", match: "glob" },
      ],
    });
    expect(approval?.rowId).toBe(h.lastRow("assistant")?.id);
    call = tools(h.lastRow("assistant"))[0];
    expect(call).toMatchObject({
      phase: "approval",
      approvalId: approval?.id,
      preview: { t: "diff", final: true },
      meta: "+2 −1",
    });
    expect(h.snap.run.phase).toBe("awaitingApproval");

    await h.intent({ kind: "approval.resolve", id: approval?.id ?? "", decision: "allow" });
    expect(gate.reply0).toEqual({ t: "gateReply", d: "allow", expect: "h1" });
    expect(h.snap.approvals).toEqual([]);
    expect(h.snap.run.phase).toBe("tool");
    const patch =
      "--- a\n+++ b\n@@ -2,1 +2,2 @@\n-  const t = getToken();\n+  const t = await refresh();\n+  cache.set(t);\n";
    h.emit(
      toolEnd("t1", "edit", "Successfully replaced 1 block in src/auth.ts.", false, { details: { diff: "", patch } }),
    );
    const result = toolResultMessage("t1", "edit", "Successfully replaced 1 block in src/auth.ts.", false, Date.now(), {
      details: { diff: "", patch },
    });
    h.emit(messageStart(result), messageEnd(result));
    h.persist("a1", final);
    h.persist("r1", result);
    h.emit(ev.turnEnd(final, [result]));
    await h.settle();
    call = tools(h.lastRow("assistant"))[0];
    expect(call).toMatchObject({
      phase: "done",
      meta: "+2 −1",
      preview: { t: "diff", final: true, diff: { firstChangedLine: 2 } },
      result: {
        isError: false,
        entryId: "r1",
        body: { inline: [{ t: "text", text: "Successfully replaced 1 block in src/auth.ts." }] },
      },
    });
    expect(call && "approvalId" in call).toBe(false);
    expect(call?.t0).toBeDefined();
    expect(call?.t1).toBeDefined();
    h.expectMirrored();
  });

  it("runs parallel calls: gates one at a time, deny with feedback, allow with a session rule that covers later calls", async () => {
    const h = await createHarness();
    await userTurn(h, "Run the tests twice");
    const calls = [
      { type: "toolCall" as const, id: "c1", name: "bash", arguments: { command: "npm test && git push --force" } },
      { type: "toolCall" as const, id: "c2", name: "bash", arguments: { command: "npm test" } },
      { type: "toolCall" as const, id: "c3", name: "bash", arguments: { command: "npm test -- auth" } },
    ];
    const final = h.assistant(calls, { stopReason: "toolUse" });
    h.emit(toolStart("c1", "bash", calls[0]?.arguments));
    const g1 = h.bridge.gate({ toolCallId: "c1", tool: "bash", input: calls[0]?.arguments });
    await h.settle();
    const a1 = h.snap.approvals[0];
    expect(a1).toMatchObject({
      kind: "bash",
      command: "npm test && git push --force",
      cwd: "/work/app",
      batch: { index: 1, count: 3 },
      reasons: ["mode"],
    });
    await h.intent({ kind: "approval.resolve", id: a1?.id ?? "", decision: "deny", feedback: "Never force-push." });
    const reason = "The user rejected this command. User feedback: Never force-push.";
    expect(g1.reply0).toEqual({ t: "gateReply", d: "deny", reason });
    expect(tools(h.lastRow("assistant"))[0]).toMatchObject({
      phase: "denied",
      denied: { by: "user", feedback: "Never force-push.", reason },
    });

    h.emit(toolStart("c2", "bash", calls[1]?.arguments));
    const g2 = h.bridge.gate({ toolCallId: "c2", tool: "bash", input: calls[1]?.arguments });
    const a2 = h.snap.approvals[0];
    expect(a2?.suggestedRules).toEqual([
      { id: `${a2?.id}.r1`, scope: "session", tool: "bash", pattern: "npm test", match: "exact" },
      { id: `${a2?.id}.r2`, scope: "session", tool: "bash", pattern: "npm test", match: "prefix" },
    ]);
    await h.intent({ kind: "approval.resolve", id: a2?.id ?? "", decision: "allowRule", ruleId: `${a2?.id}.r2` });
    expect(g2.reply0).toEqual({ t: "gateReply", d: "allow" });

    h.emit(toolStart("c3", "bash", calls[2]?.arguments));
    const g3 = h.bridge.gate({ toolCallId: "c3", tool: "bash", input: calls[2]?.arguments });
    expect(g3.reply0).toEqual({ t: "gateReply", d: "allow" });
    expect(h.snap.approvals).toEqual([]);

    h.emit(toolEnd("c1", "bash", reason, true), toolEnd("c3", "bash", "ok 3"), toolEnd("c2", "bash", "ok 2"));
    for (const [id, text, err] of [
      ["c1", reason, true],
      ["c2", "ok 2", false],
      ["c3", "ok 3", false],
    ] as const) {
      const m = toolResultMessage(id, "bash", text, err, Date.now());
      h.emit(messageStart(m), messageEnd(m));
    }
    h.emit(ev.turnEnd(final), ev.agentEnd(), ev.settled());
    await h.settle();
    expect(tools(h.lastRow("assistant")).map((c) => c.phase)).toEqual(["denied", "done", "done"]);
    h.expectMirrored();
  });

  it("nests calls made by codemode under their parent and drops their approvals when the parent ends", async () => {
    const h = await createHarness();
    await userTurn(h, "Open an issue");
    const script =
      'await mcp__github.create_issue({ title: "Flaky" });\nawait mcp__github.create_issue({ title: "Again" });';
    h.assistant([{ type: "toolCall", id: "cm", name: "codemode", arguments: { script } }], { stopReason: "toolUse" });
    h.emit(toolStart("cm", "codemode", { script }));
    let parent = tools(h.lastRow("assistant"))[0];
    expect(parent).toMatchObject({
      title: 'await mcp__github.create_issue({ title: "Flaky" });',
      preview: { t: "code", lang: "js" },
      phase: "running",
    });

    h.emit(toolStart("cm/1", "mcp__github__create_issue", { title: "Flaky" }, "cm"));
    const gate = h.bridge.gate({
      toolCallId: "cm/1",
      parentToolCallId: "cm",
      tool: "mcp__github__create_issue",
      input: { title: "Flaky" },
    });
    await h.settle();
    const approval = h.snap.approvals[0];
    expect(approval).toMatchObject({
      kind: "mcp",
      server: "github",
      title: "github › create_issue",
      parent: { toolCallId: "cm", toolName: "codemode", title: 'await mcp__github.create_issue({ title: "Flaky" });' },
      reasons: ["mode", "destructiveHint"],
      argsText: '{\n  "title": "Flaky"\n}',
    });
    expect(approval?.batch).toBeUndefined();
    parent = tools(h.lastRow("assistant"))[0];
    expect(parent?.children?.[0]).toMatchObject({
      id: "cm/1",
      kind: "mcp",
      server: "github",
      serverTool: "create_issue",
      phase: "approval",
    });

    h.emit(toolEnd("cm", "codemode", "script failed", true));
    expect(gate.reply0?.d).toBe("deny");
    expect(h.snap.approvals).toEqual([]);
    parent = tools(h.lastRow("assistant"))[0];
    expect(parent).toMatchObject({ phase: "error", children: [{ id: "cm/1", phase: "aborted" }] });
    h.expectMirrored();
  });

  it("answers immediately when the policy decides: plan mode refuses edits, auto allows them", async () => {
    const h = await createHarness();
    await h.intent({ kind: "mode.set", mode: "plan" });
    expect(h.bridge.ops).toContainEqual({ name: "plan", active: true });
    expect(h.lastRow("notice")).toMatchObject({ code: "modeChanged", params: { mode: "plan" } });
    await userTurn(h, "Plan it");
    h.assistant([{ type: "toolCall", id: "w1", name: "write", arguments: { path: "a.txt", content: "x" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("w1", "write", { path: "a.txt", content: "x" }));
    const g = h.bridge.gate({ toolCallId: "w1", tool: "write", input: { path: "a.txt", content: "x" } });
    expect(g.reply0).toMatchObject({ d: "deny", reason: expect.stringContaining("Plan mode is active") });
    expect(tools(h.lastRow("assistant"))[0]).toMatchObject({ phase: "denied", denied: { by: "plan" } });
    expect(h.snap.approvals).toEqual([]);

    await h.intent({ kind: "mode.set", mode: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "nonWrites" });
    expect(h.bridge.ops).toContainEqual({ name: "plan", active: false });
    h.assistant([{ type: "toolCall", id: "w2", name: "write", arguments: { path: "b.txt", content: "y" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("w2", "write", { path: "b.txt", content: "y" }));
    const g2 = h.bridge.gate({
      toolCallId: "w2",
      tool: "write",
      input: { path: "b.txt", content: "y" },
      preview: { kind: "file", path: "/work/app/b.txt", beforeHash: "absent", before: null, after: "y" },
    });
    expect(g2.reply0).toEqual({ t: "gateReply", d: "allow", expect: "absent" });
    expect(tools(h.lastRow("assistant")).at(-1)).toMatchObject({
      phase: "running",
      preview: { t: "diff", final: true, diff: { isNew: true, added: 1 } },
    });
    h.expectMirrored();
  });

  it("re-evaluates waiting approvals when the mode changes, and applies `similar`", async () => {
    const h = await createHarness();
    await userTurn(h, "edit two files");
    h.assistant(
      [
        { type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/a.ts", edits: [] } },
        { type: "toolCall", id: "e2", name: "edit", arguments: { path: "src/b.ts", edits: [] } },
      ],
      { stopReason: "toolUse" },
    );
    h.emit(toolStart("e1", "edit", {}), toolStart("e2", "edit", {}));
    // Nested-style overlap: two gates waiting at once.
    const g1 = h.bridge.gate({ toolCallId: "e1", tool: "edit", input: { path: "src/a.ts", edits: [] } });
    const g2 = h.bridge.gate({ toolCallId: "e2", tool: "edit", input: { path: "src/b.ts", edits: [] } });
    expect(h.snap.approvals).toHaveLength(2);
    // `similar` covers the approvals the dock showed (their ids come with the intent), not ones that came later.
    const shown = h.snap.approvals.map((a) => a.id);
    await h.intent({
      kind: "approval.resolve",
      id: shown[0] ?? "",
      decision: "deny",
      similar: true,
      similarIds: shown,
    });
    expect(g1.reply0?.d).toBe("deny");
    expect(g2.reply0?.d).toBe("deny");
    expect(h.snap.approvals).toEqual([]);

    h.assistant([{ type: "toolCall", id: "e3", name: "edit", arguments: { path: "src/c.ts", edits: [] } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("e3", "edit", {}));
    const g3 = h.bridge.gate({ toolCallId: "e3", tool: "edit", input: { path: "src/c.ts", edits: [] } });
    expect(g3.pending).toBe(true);
    await h.intent({ kind: "mode.set", mode: "acceptEdits" });
    expect(g3.reply0?.d).toBe("allow");
    expect(h.snap.approvals).toEqual([]);
    expect(tools(h.lastRow("assistant"))[0]?.phase).toBe("running");
    // A stale or unknown approval id.
    expect(await h.intent({ kind: "approval.resolve", id: "ap999", decision: "allow" })).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    h.expectMirrored();
  });

  it("removes the card when a gate goes away without our answer", async () => {
    const h = await createHarness();
    await userTurn(h, "x");
    h.assistant([{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "make" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("b1", "bash", { command: "make" }));
    const gate = h.bridge.gate({ toolCallId: "b1", tool: "bash", input: { command: "make" } });
    expect(h.snap.approvals).toHaveLength(1);
    gate.goAway();
    expect(h.snap.approvals).toEqual([]);
    expect(tools(h.lastRow("assistant"))[0]?.phase).toBe("aborted");
    h.expectMirrored();
  });

  it("tails bash output while it runs", async () => {
    const h = await createHarness({ config: { defaultMode: "auto" } });
    await userTurn(h, "test");
    h.assistant([{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "npm test" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("b1", "bash", { command: "npm test" }));
    h.bridge.gate({ toolCallId: "b1", tool: "bash", input: { command: "npm test" } });
    const partial = (text: string) =>
      ({
        type: "tool_execution_update",
        toolCallId: "b1",
        toolName: "bash",
        args: {},
        partialResult: { content: [{ type: "text", text }] },
      }) as never;
    h.emit(partial("> vitest\n"), partial("> vitest\n RUN\n"), partial("> vitest\n RUN\n ✓ 3 tests\n"));
    await h.settle();
    expect(tools(h.lastRow("assistant"))[0]?.preview).toEqual({ t: "terminal", tail: "> vitest\n RUN\n ✓ 3 tests\n" });
    h.emit(partial("[earlier output truncated]\n ✓ 4 tests\n"));
    h.emit(toolEnd("b1", "bash", "all good\n\nCommand exited with code 1", true));
    await h.settle();
    expect(tools(h.lastRow("assistant"))[0]).toMatchObject({
      phase: "error",
      preview: { t: "terminal", tail: "[earlier output truncated]\n ✓ 4 tests\n" },
      result: { isError: true, meta: { exitCode: 1 } },
    });
    h.expectMirrored();
  });
});
