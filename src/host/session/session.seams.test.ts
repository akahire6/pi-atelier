// The seams added for Wave 1 integration: delivery while streaming, checkpoints and the bridge's allow-list,
// rule storage by scope, workspace folders and protected paths, localized notices, and trust granted while open.

import type { ApprovalRule } from "@shared/approval";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_RULES_KEY } from "../ports";
import { hostProtectedGlobs } from "./approvals";
import { parseStoredRules, RuleStore } from "./rules";
import { assistantMessage, ev, messageEnd, messageStart, toolStart, userMessage } from "./testing/events";
import { MemoryStore, quietLogger } from "./testing/fakes";
import { createHarness, type Harness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

async function userTurn(h: Harness, text: string): Promise<void> {
  await h.intent({ kind: "send", text, delivery: "auto" });
  h.emit(ev.agentStart(), ev.turnStart());
  const user = userMessage(text, Date.now());
  h.emit(messageStart(user), messageEnd(user));
}

/** One assistant tool call and its gate. */
function gated(h: Harness, id: string, tool: string, input: Record<string, unknown>) {
  h.assistant([{ type: "toolCall", id, name: tool, arguments: input }], { stopReason: "toolUse" });
  h.emit(toolStart(id, tool, input));
  return h.bridge.gate({ toolCallId: id, tool, input });
}

const rule = (id: string, scope: ApprovalRule["scope"], command: string): ApprovalRule => ({
  id,
  scope,
  effect: "allow",
  match: { kind: "bashExact", command },
});

describe("send while the agent works", () => {
  it("queues `auto` the way piAtelier.chat.enterWhileStreaming says; explicit deliveries win", async () => {
    const h = await createHarness({ config: { enterWhileStreaming: "followUp" } });
    await userTurn(h, "Start");
    h.emit(messageStart(assistantMessage([], { timestamp: Date.now() })));
    await h.intent({ kind: "send", text: "later", delivery: "auto" });
    expect(h.prompts().at(-1)).toEqual({ message: "later", streamingBehavior: "followUp" });
    await h.intent({ kind: "send", text: "now", delivery: "steer" });
    expect(h.prompts().at(-1)).toEqual({ message: "now", streamingBehavior: "steer" });
    h.config.enterWhileStreaming = "steer";
    await h.intent({ kind: "send", text: "again", delivery: "auto" });
    expect(h.prompts().at(-1)).toEqual({ message: "again", streamingBehavior: "steer" });
    h.expectMirrored();
  });
});

describe("checkpoints and the bridge's allow-list (core.md §5.6)", () => {
  it("keeps edits gated in auto mode while checkpoints are on, and lets everything through when off", async () => {
    const h = await createHarness();
    await h.intent({ kind: "mode.set", mode: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "nonWrites" });
    h.config.checkpointsEnabled = false;
    // Read again before the next prompt.
    await h.intent({ kind: "send", text: "go", delivery: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "all" });
    await h.intent({ kind: "mode.set", mode: "ask" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "readOnly" });
  });

  it("Ask mode: a shell line that only reads in the workspace runs at once; anything else waits", async () => {
    const h = await createHarness();
    await userTurn(h, "Look around");
    expect(gated(h, "b1", "bash", { command: "cd /work/app && ls -la" }).reply0?.d).toBe("allow");
    expect(gated(h, "b2", "bash", { command: "git status" }).reply0?.d).toBe("allow");
    expect(gated(h, "b3", "bash", { command: "cat ~/.aws/credentials" }).pending).toBe(true);
    expect(gated(h, "b4", "bash", { command: "npm test" }).pending).toBe(true);
    expect(h.snap.approvals.map((a) => a.command)).toEqual(["cat ~/.aws/credentials", "npm test"]);
    h.expectMirrored();
  });

  // Security audit A-15: the host never passed `flags` to decide(), so nothing could turn the shortcut off.
  it("piAtelier.approval.autoAllowReadOnlyShell off: Ask asks for read-only lines; Plan still runs them", async () => {
    const h = await createHarness({ config: { autoAllowReadOnlyShell: false } });
    await userTurn(h, "Look around");
    expect(gated(h, "b1", "bash", { command: "ls -la" }).pending).toBe(true);
    expect(gated(h, "b2", "bash", { command: "git status" }).pending).toBe(true);
    expect(h.snap.approvals.map((a) => a.command)).toEqual(["ls -la", "git status"]);
    // Read on every decision: turning it back on lets the next line through.
    h.config.autoAllowReadOnlyShell = true;
    expect(gated(h, "b3", "bash", { command: "ls" }).reply0?.d).toBe("allow");
    await h.intent({ kind: "abort" });

    // Plan mode keeps its own allow-list whatever the setting says (maintainer's decision, 2026-12-03).
    h.config.autoAllowReadOnlyShell = false;
    await h.intent({ kind: "mode.set", mode: "plan" });
    await userTurn(h, "Plan it");
    expect(gated(h, "p1", "bash", { command: "ls -la" }).reply0?.d).toBe("allow");
    h.expectMirrored();
  });

  it("gates every call in auto mode while a deny rule exists, so the host can enforce it", async () => {
    const h = await createHarness();
    await h.intent({ kind: "mode.set", mode: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "nonWrites" });
    await h.userStorage.set(APPROVAL_RULES_KEY, [
      { id: "deny-push", scope: "user", effect: "deny", match: { kind: "bashPrefix", prefix: "git push" } },
    ]);
    await h.intent({ kind: "send", text: "go", delivery: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "readOnly" });
  });

  it("sends every read to the host while a deny rule covers a read tool (audit A-8)", async () => {
    const h = await createHarness();
    await h.intent({ kind: "send", text: "go", delivery: "auto" });
    expect(h.bridge.configured.at(-1)?.roots).toEqual(["/work/app"]);
    await h.userStorage.set(APPROVAL_RULES_KEY, [
      {
        id: "deny-notes",
        scope: "user",
        effect: "deny",
        match: { kind: "path", glob: "**/notes/**", tools: ["read", "grep"] },
      },
    ]);
    await h.intent({ kind: "send", text: "again", delivery: "auto" });
    expect(h.bridge.configured.at(-1)?.roots).toEqual([]);
    await h.userStorage.set(APPROVAL_RULES_KEY, []);
    await h.intent({ kind: "send", text: "once more", delivery: "auto" });
    expect(h.bridge.configured.at(-1)?.roots).toEqual(["/work/app"]);
  });
});

describe("approval rules by scope", () => {
  it("applies user rules always and workspace rules only while trusted, from approval.rules.v1", async () => {
    let trusted = true;
    const h = await createHarness({ trusted: () => trusted });
    h.workspaceStorage.data.set(APPROVAL_RULES_KEY, [
      rule("w1", "workspace", "npm test"),
      rule("x", "user", "cargo build"),
    ]);
    h.userStorage.data.set(APPROVAL_RULES_KEY, [rule("u1", "user", "make"), { id: "bad" }]);
    await userTurn(h, "Run things");
    expect(gated(h, "b1", "bash", { command: "npm test" }).reply0?.d).toBe("allow");
    expect(gated(h, "b2", "bash", { command: "make" }).reply0?.d).toBe("allow");
    // A user-scope rule in the workspace store is ignored.
    expect(gated(h, "b3", "bash", { command: "cargo build" }).pending).toBe(true);
    await h.intent({ kind: "abort" });

    trusted = false;
    h.session.onWorkspaceTrustChanged(false);
    await userTurn(h, "Again");
    // Untrusted: allow rules never auto-approve (the mode ceiling asks), and workspace rules are not even read.
    expect(gated(h, "b4", "bash", { command: "npm test" }).pending).toBe(true);
    expect(h.session.rules.all().map((r) => r.id)).toEqual(["u1"]);
    h.expectMirrored();
  });

  it("stores rules by scope and refuses workspace rules while the workspace is not trusted", async () => {
    let trusted = false;
    const workspace = new MemoryStore();
    const user = new MemoryStore();
    const store = new RuleStore({ workspace, user, workspaceTrusted: () => trusted, logger: quietLogger });
    expect(await store.add(rule("s", "session", "a"))).toEqual({ ok: true });
    expect(await store.add(rule("w", "workspace", "b"))).toEqual({ ok: false, reason: "untrusted" });
    expect(await store.add(rule("u", "user", "c"))).toEqual({ ok: true });
    trusted = true;
    expect(await store.add(rule("w", "workspace", "b"))).toEqual({ ok: true });
    expect(workspace.data.get(APPROVAL_RULES_KEY)).toEqual([rule("w", "workspace", "b")]);
    expect(user.data.get(APPROVAL_RULES_KEY)).toEqual([rule("u", "user", "c")]);
    expect(store.all().map((r) => r.id)).toEqual(["s", "w", "u"]);
    store.clearSession();
    expect(store.all().map((r) => r.id)).toEqual(["w", "u"]);
    expect(parseStoredRules([{ ...rule("m", "user", "x"), match: { kind: "nope" } }, null, 3], "user")).toEqual([]);
  });

  it("keeps every rule of an incognito chat for the session only, and still applies the stored ones", async () => {
    const workspace = new MemoryStore();
    const user = new MemoryStore();
    await user.set(APPROVAL_RULES_KEY, [rule("u0", "user", "stored")]);
    const store = new RuleStore({
      workspace,
      user,
      workspaceTrusted: () => true,
      logger: quietLogger,
      sessionOnly: true,
    });
    expect(await store.add(rule("w", "workspace", "b"))).toEqual({ ok: true });
    expect(await store.add(rule("u", "user", "c"))).toEqual({ ok: true });
    expect(workspace.data.get(APPROVAL_RULES_KEY)).toBeUndefined();
    expect(user.data.get(APPROVAL_RULES_KEY)).toEqual([rule("u0", "user", "stored")]);
    expect(store.sessionRules().map((r) => [r.id, r.scope])).toEqual([
      ["w", "session"],
      ["u", "session"],
    ]);
    expect(store.all().map((r) => r.id)).toEqual(["w", "u", "u0"]);
  });
});

describe("workspace folders and protected paths", () => {
  it("auto-approves edits inside a workspace folder in acceptEdits and asks outside or on protected paths", async () => {
    const h = await createHarness({ workspaceFolders: ["/work/app", "/work/lib"] });
    await h.intent({ kind: "mode.set", mode: "acceptEdits" });
    await userTurn(h, "Edit");
    const edit = (id: string, path: string) => gated(h, id, "edit", { path, edits: [] });
    expect(edit("e1", "src/a.ts").reply0?.d).toBe("allow");
    expect(edit("e2", "/work/lib/index.ts").reply0?.d).toBe("allow");
    expect(edit("e3", "/work/other/x.ts").pending).toBe(true);
    expect(h.snap.approvals.at(-1)?.reasons).toContain("outsideWorkspace");
    for (const [id, path] of [
      ["p1", ".git/config"],
      ["p2", ".envrc"],
      ["p3", ".env.local"],
      ["p4", "~/.ssh/config"],
      ["p5", "~/.pi/agent/settings.json"],
      ["p6", ".vscode/settings.json"],
      ["p7", "~/Library/Application Support/Code/User/settings.json"],
      ["p8", "~/.config/Code - Insiders/User/keybindings.json"],
      ["p9", "app.code-workspace"],
    ] as const) {
      expect(edit(id, path).pending, path).toBe(true);
      expect(h.snap.approvals.at(-1)?.reasons, path).toContain("protectedPath");
    }
    h.expectMirrored();
  });

  it("builds the protected globs from the home folder, escaped", () => {
    const globs = hostProtectedGlobs("C:\\Users\\me [x]");
    expect(globs).toContain("C:/Users/me [x]/AppData/Roaming/Code*/User/**");
    expect(hostProtectedGlobs("/home/a*b")).toContain("/home/a\\*b/.vscode*/**");
  });
});

describe("notices", () => {
  it("reports approvals, dialogs and a crash during a run while the chat is hidden, as data", async () => {
    const h = await createHarness();
    await userTurn(h, "Deploy");
    h.session.setVisible(false);
    gated(h, "b1", "bash", { command: "deploy.sh" });
    h.conn.ui({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Really deploy?", message: "" });
    h.conn.crash({ stderrTail: "TypeError: x\n    at main (cli.js:1:1)\nFatal: out of memory" });
    await h.settle();
    expect(h.actions.notices()).toEqual([
      { kind: "approvalWaiting", tool: "bash" },
      { kind: "dialogWaiting", title: "Really deploy?" },
      // The exit code or signal only: stderr stays in the chat (audit B-2).
      { kind: "processCrashed", detail: expect.stringMatching(/^(exit|signal):/) },
    ]);
    expect(h.actions.calls.every((c) => c.name !== "notifyNotice" || c.args[1] === "k1")).toBe(true);
  });

  it("says nothing while visible, or about a crash while idle", async () => {
    const h = await createHarness();
    await userTurn(h, "Deploy");
    gated(h, "b1", "bash", { command: "deploy.sh" });
    await h.intent({ kind: "abort" });
    h.emit({ type: "agent_settled" } as never);
    await h.settle();
    h.session.setVisible(false);
    h.conn.crash();
    await h.settle();
    expect(h.actions.notices()).toEqual([]);
  });
});

describe("workspace trust granted while the chat is open", () => {
  it("unlocks the modes at once and tells the user that a running Pi keeps its project trust", async () => {
    let trusted = false;
    const h = await createHarness({ trusted: () => trusted });
    expect(h.snap.modes).toEqual(["ask", "plan"]);
    expect(h.launcher.launches[0]?.trust).toBe("noApprove");
    trusted = true;
    h.session.onWorkspaceTrustChanged(true);
    await h.settle();
    expect(h.snap.modes).toEqual(["ask", "acceptEdits", "auto", "plan"]);
    expect(h.snap.trust).toEqual({ workspace: true, project: "untrusted" });
    expect(h.snap.onboarding).toBeUndefined();
    expect(h.actions.notices()).toEqual([{ kind: "trustGranted" }]);
    expect(await h.intent({ kind: "mode.set", mode: "auto" })).toEqual({ ok: true, data: null });
    // The next start asks the bridge to decide project trust.
    expect(await h.intent({ kind: "process.restart" })).toEqual({ ok: true, data: null });
    expect(h.launcher.launches.at(-1)?.trust).toBe("ask");
    h.session.onWorkspaceTrustChanged(true);
    expect(h.actions.notices()).toHaveLength(1);
    h.expectMirrored();
  });

  it("does not notify when Pi is not running, and falls back to ask when trust goes away", async () => {
    let trusted = false;
    const h = await createHarness({ trusted: () => trusted, noStart: true });
    trusted = true;
    h.session.onWorkspaceTrustChanged(true);
    expect(h.actions.notices()).toEqual([]);
    h.session.setVisible(true);
    await h.settle();
    expect(h.launcher.launches[0]?.trust).toBe("ask");
    await h.intent({ kind: "mode.set", mode: "auto" });
    trusted = false;
    h.session.onWorkspaceTrustChanged(false);
    expect(h.snap.mode).toBe("ask");
    expect(h.snap.modes).toEqual(["ask", "plan"]);
    expect(h.snap.onboarding).toEqual({ kind: "untrusted" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "readOnly" });
    h.expectMirrored();
  });
});
