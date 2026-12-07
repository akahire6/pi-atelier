// The approval log: one `approval: …` line per decision, with who decided, the code, how long the user took and
// the call, and nothing secret (src/host/session/approvals.ts, src/host/logText.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ev, toolStart } from "./testing/events";
import { createHarness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** One tool call from the model, gated by the bridge. */
function call(h: Harness, id: string, name: string, args: Record<string, unknown>) {
  h.emit(ev.agentStart(), ev.turnStart());
  h.assistant([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse" });
  h.emit(toolStart(id, name, args));
  return h.bridge.gate({ toolCallId: id, tool: name, input: args });
}

function approvalLines(h: Harness): string[] {
  return h.infos.filter((line) => line.startsWith("approval: "));
}

describe("approval log", () => {
  it("records what the policy allowed on its own", async () => {
    const h = await createHarness();
    const gate = call(h, "c1", "bash", { command: "ls -la" });
    expect(gate.reply0).toEqual({ t: "gateReply", d: "allow" });
    expect(approvalLines(h)).toEqual(['approval: allowed by policy (readOnlyShell): bash "ls -la"']);
  });

  it("records the question, the user's answer and how long the user took", async () => {
    const h = await createHarness();
    const command = "mkdir -p /tmp/x && unzip a.vsix -d /tmp/x";
    const gate = call(h, "c1", "bash", { command });
    const vm = h.snap.approvals[0];
    expect(vm).toBeDefined();
    await vi.advanceTimersByTimeAsync(6_000);
    await h.intent({ kind: "approval.resolve", id: vm?.id ?? "", decision: "allow" });
    expect(gate.reply0).toEqual({ t: "gateReply", d: "allow" });
    const lines = approvalLines(h);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      new RegExp(`^approval: ${vm?.id} waiting for the user \\(\\w+\\): bash "${esc(command)}"$`),
    );
    expect(lines[1]).toBe(`approval: ${vm?.id} allowed by the user after 6.0 s: bash "${command}"`);
  });

  it("records a denial without the user's feedback text, and a denial that stops the run", async () => {
    const h = await createHarness();
    call(h, "c1", "bash", { command: "git push --force" });
    const first = h.snap.approvals[0]?.id ?? "";
    await h.intent({ kind: "approval.resolve", id: first, decision: "deny", feedback: "my private note" });
    call(h, "c2", "bash", { command: "rm -rf build" });
    const second = h.snap.approvals[0]?.id ?? "";
    await h.intent({ kind: "approval.resolve", id: second, decision: "denyAndStop" });
    const lines = approvalLines(h);
    expect(lines).toContain(
      `approval: ${first} denied by the user (with feedback) after 0.0 s: bash "git push --force"`,
    );
    expect(lines).toContain(
      `approval: ${second} denied by the user and the run stopped after 0.0 s: bash "rm -rf build"`,
    );
    expect(lines.join("\n")).not.toContain("my private note");
  });

  it("records a rule the user added and the calls it allows later", async () => {
    const h = await createHarness();
    call(h, "c1", "bash", { command: "npm test" });
    const vm = h.snap.approvals[0];
    const prefixRule = vm?.suggestedRules.find((rule) => rule.match === "prefix");
    expect(prefixRule).toBeDefined();
    await h.intent({ kind: "approval.resolve", id: vm?.id ?? "", decision: "allowRule", ruleId: prefixRule?.id ?? "" });
    const later = call(h, "c2", "bash", { command: "npm test -- auth" });
    expect(later.reply0).toEqual({ t: "gateReply", d: "allow" });
    const lines = approvalLines(h);
    expect(lines).toContain(
      `approval: ${vm?.id} allowed by the user and added a session rule prefix "npm test" after 0.0 s: bash "npm test"`,
    );
    expect(lines.at(-1)).toBe(
      'approval: allowed by session rule prefix "npm test" (allowRule): bash "npm test -- auth"',
    );
  });

  it("records a call that was still waiting when the run stopped", async () => {
    const h = await createHarness();
    call(h, "c1", "bash", { command: "rm -rf build" });
    const id = h.snap.approvals[0]?.id ?? "";
    await h.intent({ kind: "abort" });
    expect(approvalLines(h).slice(1)).toEqual([
      `approval: ${id} dropped: the run stopped before the user answered: bash "rm -rf build"`,
    ]);
  });

  it("never records credentials, URL queries or invisible characters as they are", async () => {
    const h = await createHarness();
    call(h, "c1", "bash", {
      command:
        'OVSX_PAT=pat-SECRET-1 npx ovsx publish && curl -H "Authorization: Bearer eyJSECRET2.x.y" ' +
        "-u alice:SECRET-3 https://api.example.com/v1?key=SECRET-4 --api-key SECRET-5",
    });
    call(h, "c2", "web_fetch", { url: "https://docs.example.com/guide?token=SECRET-6#top" });
    call(h, "c3", "bash", { command: "ls\r#; touch pwned" });
    const text = approvalLines(h).join("\n");
    for (const secret of ["SECRET-1", "SECRET2", "SECRET-3", "SECRET-4", "SECRET-5", "SECRET-6"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("OVSX_PAT=***");
    expect(text).toContain("https://api.example.com/v1?…");
    expect(text).toContain("web_fetch https://docs.example.com/guide?…");
    expect(text).toContain('bash "ls⟨U+000D⟩#; touch pwned"');
  });

  it("records what the bridge runs on its own in Auto mode, but not plain reads", async () => {
    const h = await createHarness();
    await h.intent({ kind: "mode.set", mode: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "nonWrites" });
    h.emit(ev.agentStart(), ev.turnStart());
    h.emit(toolStart("c1", "bash", { command: "npm install && rm -rf /tmp/cache" }));
    h.emit(toolStart("c2", "read", { path: "src/index.ts" }));
    h.emit(toolStart("c3", "web_fetch", { url: "https://example.com/a?token=SECRET-7" }));
    // Edits still reach the host while checkpoints are on.
    h.emit(toolStart("c4", "edit", { path: "src/a.ts", edits: [] }));
    const edit = h.bridge.gate({ toolCallId: "c4", tool: "edit", input: { path: "src/a.ts", edits: [] } });
    expect(edit.reply0).toEqual({ t: "gateReply", d: "allow" });
    expect(approvalLines(h)).toEqual([
      'approval: allowed by the bridge in Auto mode (nonWrites): bash "npm install && rm -rf /tmp/cache"',
      "approval: allowed by the bridge in Auto mode (nonWrites): web_fetch https://example.com/a?…",
      "approval: allowed by policy (autoMode): edit src/a.ts",
    ]);
  });
});

function esc(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
