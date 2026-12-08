import path from "node:path";
import type { SessionEntry } from "@shared/protocol/pi-rpc";
import { type AssistantRowVM, type ToolBlockVM, UI_LIMITS, type UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DiffRequest, PiLaunchError } from "../ports";
import {
  assistantEntry,
  assistantMessage,
  entry,
  ev,
  messageEnd,
  messageStart,
  streamText,
  toolResultEntry,
  toolStart,
  userEntry,
  userMessage,
} from "./testing/events";
import { LOCAL_PI_MODEL } from "./testing/fakes";
import { createHarness, type Harness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

async function running(h: Harness): Promise<void> {
  await h.intent({ kind: "send", text: "Deploy", delivery: "auto" });
  h.emit(ev.agentStart(), ev.turnStart());
  const user = userMessage("Deploy", Date.now());
  h.emit(messageStart(user), messageEnd(user));
}

describe("stop", () => {
  it("denies gates, cancels dialogs and takes the queue back before sending abort", async () => {
    const h = await createHarness();
    await running(h);
    h.assistant([{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "deploy.sh" } }], {
      stopReason: "toolUse",
    });
    h.emit(toolStart("b1", "bash", { command: "deploy.sh" }));
    const gate = h.bridge.gate({ toolCallId: "b1", tool: "bash", input: { command: "deploy.sh" } });
    h.conn.ui({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Really?", message: "Prod" });
    h.emit(ev.queue(["also tests"], ["then docs"]));
    h.conn.on("clear_queue", () => ({ steering: ["also tests"], followUp: ["then docs"] }));
    await h.settle();
    expect(h.snap.approvals).toHaveLength(1);
    expect(h.snap.dialogs).toHaveLength(1);
    h.log.length = 0;

    expect(await h.intent({ kind: "abort" })).toEqual({ ok: true, data: null });
    const order = ["bridge.denyAllPending", "respondUi:cancelled:d1", "rpc:clear_queue", "rpc:abort"].map((step) =>
      h.log.indexOf(step),
    );
    expect(order.every((index) => index !== -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(gate.reply0).toMatchObject({
      d: "deny",
      reason: "The approval request was cancelled, so this tool call did not run.",
    });
    expect(h.snap.approvals).toEqual([]);
    expect(h.snap.dialogs).toEqual([]);
    expect(h.uiActions).toContainEqual({ t: "setDraft", text: "also tests\n\nthen docs" });

    h.emit(ev.queue([], []), ev.agentEnd(), ev.settled(true));
    await h.settle();
    expect(h.snap.run.phase).toBe("idle");
    const tool = ((h.lastRow("assistant") as AssistantRowVM).blocks[0] as ToolBlockVM).call;
    expect(["denied", "aborted"]).toContain(tool.phase);
    expect(h.session.busy).toBe(false);
    h.expectMirrored();
  });

  it("marks a half-streamed answer as aborted when the run settles", async () => {
    const h = await createHarness();
    await running(h);
    h.emit(messageStart(assistantMessage([], { timestamp: Date.now() })), ...streamText(0, "Partial"));
    await h.intent({ kind: "abort" });
    h.emit(ev.agentEnd(), ev.settled(true));
    await h.settle();
    expect(h.lastRow("assistant")).toMatchObject({ status: "aborted", blocks: [{ text: "Partial", done: true }] });
    h.expectMirrored();
  });

  it("does nothing when idle", async () => {
    const h = await createHarness();
    h.log.length = 0;
    expect(await h.intent({ kind: "abort" })).toEqual({ ok: true, data: null });
    expect(h.log).not.toContain("rpc:abort");
  });
});

describe("compaction", () => {
  function history(conn: { entries: SessionEntry[]; leafId: string | null }) {
    conn.entries.push(
      userEntry("u1", null, "q1", 1),
      assistantEntry("a1", "u1", [{ type: "text", text: "r1" }], { timestamp: 2 }),
      userEntry("u2", "a1", "q2", 3),
      assistantEntry("a2", "u2", [{ type: "text", text: "r2" }], { timestamp: 4 }),
    );
    conn.leafId = "a2";
  }

  it("shows a running divider, moves it before the first kept row and dims what was summarized", async () => {
    const h = await createHarness({ setup: history });
    h.emit({ type: "compaction_start", reason: "threshold" });
    expect(h.snap.run.phase).toBe("compacting");
    expect(h.lastRow()).toMatchObject({ kind: "compaction", running: true, reason: "threshold", summary: "" });
    expect(h.session.busy).toBe(true);
    await h.settle();

    h.persistEntry(
      entry("c9", "a2", { type: "compaction", summary: "## Goal", firstKeptEntryId: "u2", tokensBefore: 31_400 }),
    );
    h.emit({
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "## Goal", firstKeptEntryId: "u2", tokensBefore: 31_400, estimatedTokensAfter: 9_100 },
      aborted: false,
      willRetry: false,
    });
    await h.settle();
    expect(h.rows().map((r) => [r.kind, r.entryId, r.inContext])).toEqual([
      ["user", "u1", false],
      ["assistant", "a1", false],
      ["compaction", "c9", undefined],
      ["user", "u2", undefined],
      ["assistant", "a2", undefined],
    ]);
    expect(h.rows()[2]).toMatchObject({ running: false, summary: "## Goal", tokensBefore: 31_400, tokensAfter: 9_100 });
    expect(h.snap.run.phase).toBe("idle");
    expect(h.session.busy).toBe(false);
    h.expectMirrored();
  });

  it("matches the compaction entry even when a reconciliation sees it before compaction_end", async () => {
    const h = await createHarness({ setup: history });
    h.emit({ type: "compaction_start", reason: "overflow" });
    h.persistEntry(
      entry("c9", "a2", { type: "compaction", summary: "S", firstKeptEntryId: "u2", tokensBefore: 40_000 }),
    );
    h.emit(ev.turnEnd(assistantMessage([], { timestamp: 9 })));
    await h.settle();
    h.emit({
      type: "compaction_end",
      reason: "overflow",
      result: { summary: "S", firstKeptEntryId: "u2", tokensBefore: 40_000 },
      aborted: false,
      willRetry: true,
    });
    await h.settle();
    const dividers = h.rows().filter((r) => r.kind === "compaction");
    expect(dividers).toHaveLength(1);
    expect(dividers[0]).toMatchObject({ entryId: "c9", reason: "overflow", running: false });
    h.expectMirrored();
  });

  it("sends manual compaction with instructions and removes an aborted divider", async () => {
    const h = await createHarness({ setup: history });
    expect(await h.intent({ kind: "compact", instructions: "Keep the API notes" })).toEqual({ ok: true, data: null });
    expect(h.conn.requests.find((r) => r.type === "compact")?.params).toEqual({
      customInstructions: "Keep the API notes",
    });
    h.emit({ type: "compaction_start", reason: "manual" });
    h.emit({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
    await h.settle();
    expect(h.rows().some((r) => r.kind === "compaction")).toBe(false);
    h.emit({ type: "compaction_start", reason: "manual" });
    h.emit({
      type: "compaction_end",
      reason: "manual",
      aborted: false,
      willRetry: false,
      errorMessage: "Compaction failed: Nothing to compact",
    });
    await h.settle();
    expect(h.lastRow("compaction")).toMatchObject({ running: false, error: "Compaction failed: Nothing to compact" });
    expect(await h.intent({ kind: "slash.run", name: "compact" })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "autoCompact.set", enabled: false })).toEqual({ ok: true, data: null });
    expect(h.snap.context?.autoCompact).toBe(false);
    h.expectMirrored();
  });
});

describe("extension UI", () => {
  it("shows dialogs as cards, retires them at their deadline and answers through the connection", async () => {
    const h = await createHarness();
    h.conn.ui({
      type: "extension_ui_request",
      id: "d1",
      method: "select",
      title: "Which environment?",
      options: ["staging", "production"],
      timeout: 6000,
    });
    await h.settle();
    expect(h.snap.dialogs).toEqual([
      {
        id: "d1",
        method: "select",
        title: "Which environment?",
        options: ["staging", "production"],
        deadline: expect.any(Number),
        ts: expect.any(Number),
      },
    ]);
    const deadline = h.snap.dialogs[0]?.deadline ?? 0;
    expect(deadline - (h.snap.dialogs[0]?.ts ?? 0)).toBe(6000);
    expect(h.snap.run.phase).toBe("awaitingApproval");
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.snap.dialogs[0]).toMatchObject({ id: "d1", expired: true });
    expect(h.snap.run.phase).toBe("idle");
    expect(await h.intent({ kind: "dialog.value", id: "d1", value: "staging" })).toMatchObject({
      ok: false,
      error: { code: "expired" },
    });
    expect(h.snap.dialogs).toEqual([]);
    expect(h.conn.uiResponses).toEqual([]);

    h.conn.ui({ type: "extension_ui_request", id: "d2", method: "confirm", title: "Migrate?", message: "3 pending" });
    expect(await h.intent({ kind: "dialog.value", id: "d2", value: "yes" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(await h.intent({ kind: "dialog.confirm", id: "d2", confirmed: true })).toEqual({ ok: true, data: null });
    h.conn.ui({ type: "extension_ui_request", id: "d3", method: "input", title: "Release tag", placeholder: "v1.4.0" });
    expect(h.snap.dialogs[0]).toMatchObject({ method: "input", placeholder: "v1.4.0" });
    expect(await h.intent({ kind: "dialog.value", id: "d3", value: "v1.4.1" })).toEqual({ ok: true, data: null });
    h.conn.ui({ type: "extension_ui_request", id: "d4", method: "editor", title: "Notes", prefill: "## v1.4.1" });
    expect(await h.intent({ kind: "dialog.openInEditor", id: "d4" })).toMatchObject({
      ok: false,
      error: { code: "failed" },
    });
    expect(await h.intent({ kind: "dialog.cancel", id: "d4" })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "dialog.cancel", id: "d4" })).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    expect(h.conn.uiResponses).toEqual([
      { type: "extension_ui_response", id: "d2", confirmed: true },
      { type: "extension_ui_response", id: "d3", value: "v1.4.1" },
      { type: "extension_ui_response", id: "d4", cancelled: true },
    ]);
    h.expectMirrored();
  });

  it("closes the dialogs an aborted run opened, and keeps the others", async () => {
    const h = await createHarness();
    const dialog = (id: string) =>
      h.conn.ui({ type: "extension_ui_request", id, method: "confirm", title: id, message: "?" });
    dialog("before"); // outside any run: a command's dialog
    h.emit(ev.agentStart());
    dialog("inRun"); // waits on the run's signal; an extension aborts the run
    h.emit(ev.agentEnd(), ev.settled(true));
    await h.settle();
    expect(h.snap.dialogs.map((d) => d.id)).toEqual(["before"]);
    expect(h.conn.uiResponses).toEqual([{ type: "extension_ui_response", id: "inRun", cancelled: true }]);
    // A run that ends normally leaves its dialogs: nothing awaited them, the extension may still want an answer.
    h.emit(ev.agentStart());
    dialog("later");
    h.emit(ev.agentEnd(), ev.settled());
    await h.settle();
    expect(h.snap.dialogs.map((d) => d.id)).toEqual(["before", "later"]);
    h.expectMirrored();
  });

  it("applies status, widgets, title, notifications and editor text", async () => {
    const h = await createHarness();
    h.conn.ui({ type: "extension_ui_request", id: "1", method: "setStatus", statusKey: "lint", statusText: "lint ok" });
    h.conn.ui({
      type: "extension_ui_request",
      id: "2",
      method: "setStatus",
      statusKey: "deploy",
      statusText: "waiting",
    });
    h.conn.ui({
      type: "extension_ui_request",
      id: "3",
      method: "setWidget",
      widgetKey: "plan",
      widgetLines: ["1. build", "2. ship"],
      widgetPlacement: "belowEditor",
    });
    h.conn.ui({ type: "extension_ui_request", id: "4", method: "setTitle", title: "deploy › staging" });
    h.conn.ui({ type: "extension_ui_request", id: "5", method: "setStatus", statusKey: "deploy" });
    h.conn.ui({ type: "extension_ui_request", id: "6", method: "notify", message: "Deployed", notifyType: "warning" });
    h.conn.ui({ type: "extension_ui_request", id: "7", method: "set_editor_text", text: "/deploy prod" });
    await h.settle();
    expect(h.snap.ext).toEqual({
      statuses: { lint: "lint ok" },
      widgets: [{ key: "plan", lines: ["1. build", "2. ship"], placement: "belowEditor" }],
      title: "deploy › staging",
    });
    h.conn.ui({ type: "extension_ui_request", id: "8", method: "setWidget", widgetKey: "plan" });
    expect(h.snap.ext.widgets).toEqual([]);
    expect(h.uiActions).toEqual([
      { t: "toast", toast: { level: "warning", code: "extNotify", text: "Deployed", sticky: true } },
      { t: "setDraft", text: "/deploy prod" },
    ]);
    h.expectMirrored();
  });
});

describe("paging and deferred content", () => {
  it("loads the newest turns first and prepends older pages on request", async () => {
    const h = await createHarness({
      setup: (conn) => {
        let parent: string | null = null;
        for (let i = 0; i < 70; i++) {
          conn.entries.push(userEntry(`u${i}`, parent, `question ${i}`, i * 2));
          conn.entries.push(
            assistantEntry(`a${i}`, `u${i}`, [{ type: "text", text: `answer ${i}` }], { timestamp: i * 2 + 1 }),
          );
          parent = `a${i}`;
        }
        conn.leafId = parent;
      },
    });
    expect(h.snap.rows).toHaveLength(UI_LIMITS.pageTurns * 2);
    expect(h.snap.rows[0]?.id).toBe("e:u40");
    expect(h.snap.page).toEqual({ hasMoreBefore: true, hiddenBefore: 80 });
    expect(await h.intent({ kind: "rows.loadBefore" })).toEqual({ ok: true, data: { loaded: 60 } });
    expect(h.snap.rows[0]?.id).toBe("e:u10");
    expect(await h.intent({ kind: "rows.loadBefore" })).toEqual({ ok: true, data: { loaded: 20 } });
    expect(h.snap.page).toEqual({ hasMoreBefore: false, hiddenBefore: 0 });
    expect(await h.intent({ kind: "rows.loadBefore" })).toEqual({ ok: true, data: { loaded: 0 } });
    expect(h.snap.rows).toHaveLength(140);
    h.expectMirrored();
  });

  it("serves deferred bodies and images by key", async () => {
    const big = "line\n".repeat(4000);
    const h = await createHarness({
      setup: (conn) => {
        conn.entries.push(
          {
            type: "message",
            id: "u1",
            parentId: null,
            timestamp: "2026-12-02T05:00:01.000Z",
            message: {
              role: "user",
              content: [
                { type: "text", text: "see" },
                { type: "image", data: "iVBORw0KGgoAAAANSUhEUg==", mimeType: "image/png" },
              ],
              timestamp: 1,
            },
          } as SessionEntry,
          assistantEntry(
            "a1",
            "u1",
            [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat log" } }],
            { stopReason: "toolUse", timestamp: 2 },
          ),
          toolResultEntry("r1", "a1", "c1", "bash", big, false, 3),
        );
        conn.leafId = "r1";
      },
    });
    const call = ((h.row("e:a1") as AssistantRowVM).blocks[0] as ToolBlockVM).call;
    const body = call.result?.body;
    if (!body || !("deferred" in body)) throw new Error("expected a deferred body");
    expect(await h.intent({ kind: "body.get", key: body.deferred.key })).toEqual({
      ok: true,
      data: { blocks: [{ t: "text", text: big }] },
    });
    expect(await h.intent({ kind: "body.get", key: "missing" })).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    const image = (h.row("e:u1") as UserRowVM).attachments[0]?.image;
    expect(await h.intent({ kind: "image.get", id: image?.id ?? "" })).toEqual({
      ok: true,
      data: { mime: "image/png", dataBase64: "iVBORw0KGgoAAAANSUhEUg==" },
    });
    h.expectMirrored();
  });
});

describe("model, thinking and other intents", () => {
  it("lists and switches models and thinking levels with visible notices", async () => {
    const other = {
      ...LOCAL_PI_MODEL,
      id: "gemma-3-27b",
      name: "Gemma",
      input: ["text", "image"],
      contextWindow: 131_072,
      reasoning: false,
    };
    const h = await createHarness({
      setup: (conn) => {
        conn.on("get_available_models", () => ({ models: [LOCAL_PI_MODEL, other] }));
        conn.on("set_model", () => other);
      },
    });
    const list = await h.intent({ kind: "model.list" });
    expect(list).toMatchObject({
      ok: true,
      data: {
        models: [
          { provider: "local", id: "qwen3-coder-30b", current: true, local: true, vision: false },
          { provider: "local", id: "gemma-3-27b", current: false, vision: true, contextWindow: 131_072 },
        ],
      },
    });
    expect(await h.intent({ kind: "model.set", provider: "local", id: "gemma-3-27b" })).toEqual({
      ok: true,
      data: null,
    });
    expect(h.conn.requests.find((r) => r.type === "set_model")?.params).toEqual({
      provider: "local",
      modelId: "gemma-3-27b",
    });
    expect(h.snap.model).toMatchObject({ id: "gemma-3-27b", vision: true, reasoning: false, contextWindow: 131_072 });
    expect(h.snap.context).toMatchObject({ window: 131_072 });
    expect(h.lastRow("notice")).toMatchObject({
      code: "modelChanged",
      params: { provider: "local", model: "gemma-3-27b" },
    });

    expect(await h.intent({ kind: "thinking.set", level: "high" })).toEqual({ ok: true, data: null });
    expect(h.snap.model?.thinking).toBe("high");
    expect(h.lastRow("notice")).toMatchObject({ code: "thinkingChanged", params: { level: "high" } });
    // Pi clamps an unsupported level and reports no change: no second notice, and the effective level stays.
    const notices = h.rows().filter((r) => r.kind === "notice").length;
    expect(await h.intent({ kind: "thinking.set", level: "max" })).toEqual({ ok: true, data: null });
    expect(h.snap.model?.thinking).toBe("high");
    expect(h.snap.model?.thinkingLevels).not.toContain("max");
    expect(h.rows().filter((r) => r.kind === "notice")).toHaveLength(notices);
    h.emit({ type: "thinking_level_changed", level: "low" });
    expect(h.snap.model?.thinking).toBe("low");
    h.expectMirrored();
  });

  it("reports extension commands that consumed the prompt as handled and returns to idle", async () => {
    const h = await createHarness({ setup: (conn) => conn.on("prompt", () => ({ disposition: "handled" })) });
    expect(await h.intent({ kind: "send", text: "/deploy staging", delivery: "auto" })).toEqual({
      ok: true,
      data: { disposition: "handled" },
    });
    expect(h.snap.run.phase).toBe("idle");
    expect(h.session.busy).toBe(false);
    expect(await h.intent({ kind: "send", text: "   ", delivery: "auto" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    h.expectMirrored();
  });

  it("runs built-in slash commands", async () => {
    const h = await createHarness({
      setup: (conn) => conn.on("get_last_assistant_text", () => ({ text: "the answer" })),
    });
    expect(await h.intent({ kind: "slash.run", name: "model" })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "slash.run", name: "mode", args: "plan" })).toEqual({ ok: true, data: null });
    expect(h.snap.mode).toBe("plan");
    expect(await h.intent({ kind: "slash.run", name: "mode", args: "bogus" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(await h.intent({ kind: "slash.run", name: "name", args: "Auth refactor" })).toEqual({
      ok: true,
      data: null,
    });
    expect(h.snap.session?.name).toBe("Auth refactor");
    expect(h.titles.at(-1)).toBe("Auth refactor");
    expect(await h.intent({ kind: "slash.run", name: "copy" })).toEqual({ ok: true, data: null });
    expect(h.actions.calls).toContainEqual({ name: "copyToClipboard", args: ["the answer"] });
    expect(await h.intent({ kind: "slash.run", name: "export" })).toEqual({ ok: true, data: null });
    // Pi writes the export in the chat's folder and answers with that (relative) path (audit B-14).
    expect(h.actions.calls).toContainEqual({
      name: "openFile",
      args: [path.resolve("/work/app", "pi-session-abc.html"), undefined],
    });
    expect(await h.intent({ kind: "slash.run", name: "tree" })).toEqual({ ok: true, data: null });
    expect(h.actions.calls.at(-1)).toEqual({ name: "focusSessionTree", args: [] });
    expect(h.snap.commands.find((c) => c.name === "tree")).toMatchObject({ source: "builtin", supported: true });
    expect(await h.intent({ kind: "slash.run", name: "nope" })).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(h.uiActions).toContainEqual({ t: "openPicker", picker: "model" });
    h.expectMirrored();
  });

  it("opens files, links, settings, logs and the terminal through HostActions", async () => {
    const h = await createHarness();
    await h.intent({ kind: "open.file", path: "src/auth.ts", line: 10, endLine: 12 });
    expect(h.actions.calls.at(-1)).toEqual({
      name: "openFile",
      args: [path.resolve("/work/app", "src/auth.ts"), { line: 10, endLine: 12 }],
    });
    expect(await h.intent({ kind: "open.link", url: "https://example.com" })).toEqual({ ok: true, data: null });
    h.actions.linkAllowed = false;
    expect(await h.intent({ kind: "open.link", url: "javascript:alert(1)" })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    await h.intent({ kind: "open.settings", tab: "models" });
    await h.intent({ kind: "open.logs" });
    await h.intent({ kind: "open.terminal" });
    expect(await h.intent({ kind: "open.sessionFile" })).toMatchObject({ ok: false, error: { code: "notFound" } });
    await h.intent({ kind: "copy", text: "hello" });
    expect(h.actions.calls.map((c) => c.name)).toEqual([
      "openFile",
      "openLink",
      "openLink",
      "openSettings",
      "showLogs",
      "openInTerminal",
      "copyToClipboard",
    ]);
    expect(h.uiActions).toContainEqual({ t: "toast", toast: { level: "info", code: "copied" } });
    expect(await h.intent({ kind: "onboarding.action", action: "openModelSettings" })).toEqual({
      ok: true,
      data: null,
    });
    expect(await h.intent({ kind: "bash.abort" })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "retry.abort" })).toEqual({ ok: true, data: null });
  });

  it("leaves pref.set to the VS Code layer", async () => {
    const h = await createHarness();
    expect(await h.intent({ kind: "pref.set", key: "density", value: "focus" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(h.actions.calls).toEqual([]);
  });
});

describe("onboarding actions", () => {
  it("opens the install guide and the trust editor, and detects model servers through the model services", async () => {
    const h = await createHarness();
    expect(await h.intent({ kind: "onboarding.action", action: "openInstallGuide" })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "onboarding.action", action: "manageTrust" })).toEqual({ ok: true, data: null });
    expect(await h.intent({ kind: "onboarding.action", action: "detectServers" })).toEqual({ ok: true, data: null });
    expect(h.actions.calls.map((c) => c.name)).toEqual(["openInstallGuide", "manageTrust", "detectModelServers"]);
    // No setup panel is showing: nothing to update.
    expect(h.snap.onboarding).toBeUndefined();
  });

  it("shows how many model servers a scan found on the model setup panel", async () => {
    const h = await createHarness({
      launcher: {
        launchError: new PiLaunchError("exited", "Pi exited", { exitCode: 1, stderrTail: "No models available." }),
      },
    });
    expect(h.snap.onboarding).toEqual({ kind: "noModel" });
    h.actions.detectedServers = 2;
    expect(await h.intent({ kind: "onboarding.action", action: "detectServers" })).toEqual({ ok: true, data: null });
    expect(h.snap.onboarding).toEqual({ kind: "noModel", detectedServers: 2 });
    h.expectMirrored();
  });

  it("falls back to the Models tab when the VS Code layer cannot detect servers", async () => {
    const h = await createHarness();
    (h.actions as { detectModelServers?: unknown }).detectModelServers = undefined;
    expect(await h.intent({ kind: "onboarding.action", action: "detectServers" })).toEqual({ ok: true, data: null });
    expect(h.actions.calls).toEqual([{ name: "openSettings", args: ["models"] }]);
  });

  it("looks for Pi again after the user picked an executable, and not when they cancelled", async () => {
    const h = await createHarness({
      launcher: { locate: { ok: false, failure: { reason: "notFound", searched: ["PATH"] } } },
    });
    expect(h.snap.onboarding?.kind).toBe("piMissing");
    expect(await h.intent({ kind: "onboarding.action", action: "pickPiPath" })).toEqual({ ok: true, data: null });
    expect(h.launcher.invalidated).toBe(0);
    expect(h.snap.onboarding?.kind).toBe("piMissing");

    h.actions.pickResult = true;
    h.launcher.options.locate = { ok: true };
    expect(await h.intent({ kind: "onboarding.action", action: "pickPiPath" })).toEqual({ ok: true, data: null });
    await h.settle();
    expect(h.launcher.invalidated).toBe(1);
    expect(h.snap.onboarding).toBeUndefined();
    expect(h.snap.link.state).toBe("ready");
    h.expectMirrored();
  });
});

describe("native diff of a pending approval", () => {
  const input = { path: "src/a.ts", edits: [{ oldText: "one", newText: "two" }] };
  const preview = (before: string, after: string) => ({
    kind: "file" as const,
    path: "/work/app/src/a.ts",
    beforeHash: "h",
    before,
    after,
  });

  async function waitingEdit(refresh: boolean) {
    const h = await createHarness();
    const refreshed: DiffRequest[] = [];
    const closed: string[] = [];
    Object.assign(h.actions, {
      refreshDiff: (request: DiffRequest) => {
        refreshed.push(request);
        return refresh;
      },
      closeDiff: (key: string) => closed.push(key),
    });
    await running(h);
    h.assistant([{ type: "toolCall", id: "e1", name: "edit", arguments: input }], { stopReason: "toolUse" });
    h.emit(toolStart("e1", "edit", input));
    h.bridge.gate({ toolCallId: "e1", tool: "edit", input, preview: preview("one\n", "two\n") });
    await h.settle();
    const id = h.snap.approvals[0]?.id ?? "";
    expect(await h.intent({ kind: "approval.openDiff", id })).toEqual({ ok: true, data: null });
    const opened = h.actions.calls.find((c) => c.name === "openDiff")?.args[0] as DiffRequest;
    // The file changed while waiting: the bridge asks again with a fresh preview.
    h.bridge.gate({ toolCallId: "e1", tool: "edit", input, rev: 1, preview: preview("one!\n", "two!\n") });
    await h.settle();
    expect(h.snap.approvals).toEqual([expect.objectContaining({ id, rev: 1 })]);
    return { h, id, opened, refreshed, closed };
  }

  it("puts a recomputed proposal into the open editor instead of closing it", async () => {
    const { h, id, opened, refreshed, closed } = await waitingEdit(true);
    expect(closed).toEqual([]);
    expect(refreshed).toEqual([
      expect.objectContaining({ key: opened.key, approvalId: id, before: "one!\n", after: "two!\n" }),
    ]);
    // A decision made on the old proposal is ignored; one on the refreshed proposal counts.
    opened.onDecision?.({ accept: true });
    expect(h.snap.approvals).toHaveLength(1);
    refreshed[0]?.onDecision?.({ accept: false });
    await h.settle();
    expect(h.snap.approvals).toEqual([]);
    expect(closed).toEqual([opened.key]);
    h.expectMirrored();
  });

  it("closes the editor when it cannot be refreshed", async () => {
    const { opened, refreshed, closed } = await waitingEdit(false);
    expect(refreshed).toHaveLength(1);
    expect(closed).toEqual([opened.key]);
  });
});

describe("the user's version of a proposal (core.md §6.2, §6.4)", () => {
  const input = { path: "src/a.ts", edits: [{ oldText: "one", newText: "two" }] };
  const preview = (before: string, after: string) => ({
    kind: "file" as const,
    path: "/work/app/src/a.ts",
    beforeHash: `h-${before}`,
    before,
    after,
  });

  /** An edit waiting for approval, open in the diff editor, where the user typed `edited` (or nothing). */
  async function editedInEditor(edited: string | undefined, calls: string[] = ["e1"]) {
    const h = await createHarness();
    const opened: DiffRequest[] = [];
    const versions = new Map<string, string>();
    Object.assign(h.actions, {
      openDiff: async (request: DiffRequest) => {
        opened.push(request);
      },
      closeDiff: () => {},
      editedProposal: (key: string) => versions.get(key),
    });
    await running(h);
    h.assistant(
      calls.map((id) => ({ type: "toolCall", id, name: "edit", arguments: input })),
      { stopReason: "toolUse" },
    );
    const gates = calls.map((id) =>
      h.bridge.gate({ toolCallId: id, tool: "edit", input, preview: preview("one\n", "two\n") }),
    );
    await h.settle();
    const ids = h.snap.approvals.map((a) => a.id);
    for (const id of ids) expect(await h.intent({ kind: "approval.openDiff", id })).toEqual({ ok: true, data: null });
    if (edited !== undefined && opened[0]?.key) versions.set(opened[0].key, edited);
    return { h, ids, gates, opened, versions };
  }

  it("Allow in the chat sends the version edited in the diff editor", async () => {
    const { h, ids, gates } = await editedInEditor("mine\n");
    expect(await h.intent({ kind: "approval.resolve", id: ids[0] ?? "", decision: "allow" })).toEqual({
      ok: true,
      data: null,
    });
    await h.settle();
    expect(gates[0]?.replies).toEqual([{ t: "gateReply", d: "allow", expect: "h-one\n", content: "mine\n" }]);
    h.expectMirrored();
  });

  it("Allow in the chat sends the proposal as it is when the editor has no change", async () => {
    const { h, ids, gates } = await editedInEditor(undefined);
    await h.intent({ kind: "approval.resolve", id: ids[0] ?? "", decision: "allow" });
    await h.settle();
    expect(gates[0]?.replies).toEqual([{ t: "gateReply", d: "allow", expect: "h-one\n" }]);
  });

  it("allowing similar approvals gives each its own version", async () => {
    const { h, ids, gates } = await editedInEditor("mine\n", ["e1", "e2"]);
    const [first, second] = ids;
    // The first approval's editor holds an edit; the user answers the second one "and similar".
    expect(
      await h.intent({
        kind: "approval.resolve",
        id: second ?? "",
        decision: "allow",
        similar: true,
        similarIds: [first ?? "", second ?? ""],
      }),
    ).toEqual({ ok: true, data: null });
    await h.settle();
    expect(gates[0]?.replies).toEqual([{ t: "gateReply", d: "allow", expect: "h-one\n", content: "mine\n" }]);
    expect(gates[1]?.replies).toEqual([{ t: "gateReply", d: "allow", expect: "h-one\n" }]);
  });

  it("shows the user's version again when the file changed before it could be applied", async () => {
    const { h, opened } = await editedInEditor(undefined);
    // Accept in the editor with the user's text; the bridge finds the file changed (`expect`) and asks again.
    opened[0]?.onDecision?.({ accept: true, content: "mine\n" });
    await h.settle();
    h.bridge.gate({ toolCallId: "e1", tool: "edit", input, rev: 1, preview: preview("one!\n", "two!\n") });
    await h.settle();
    const again = opened[1];
    expect(again).toMatchObject({ before: "one!\n", after: "two!\n", edited: "mine\n" });
    expect(again?.approvalId).toBe(h.snap.approvals[0]?.id);
    h.expectMirrored();
  });
});
