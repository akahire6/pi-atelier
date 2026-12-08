// Calls of one assistant message are all judged before any of them runs (security review 2026-12-08): while an allowed
// call that may change the disk has not finished, the host allows nothing else on the strength of the disk.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ev, toolEnd, toolStart } from "./testing/events";
import { createHarness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Call = { id: string; name: string; args: Record<string, unknown> };

/** One assistant message with these calls; returns a function that gates one of them. */
function batch(h: Harness, calls: Call[]) {
  h.emit(ev.agentStart(), ev.turnStart());
  h.assistant(
    calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
    { stopReason: "toolUse" },
  );
  return (id: string) => {
    const c = calls.find((x) => x.id === id) as Call;
    h.emit(toolStart(c.id, c.name, c.args));
    return h.bridge.gate({ toolCallId: c.id, tool: c.name, input: c.args });
  };
}

describe("a batch with a call that may change the disk", () => {
  it("asks for a later read until that call has finished", async () => {
    const h = await createHarness();
    await h.intent({ kind: "mode.set", mode: "acceptEdits" });
    const gate = batch(h, [
      { id: "w1", name: "write", args: { path: ".gitignore", content: "node_modules/\n" } },
      { id: "g1", name: "grep", args: { pattern: "KEY", path: "src" } },
    ]);
    expect(gate("w1").reply0).toMatchObject({ t: "gateReply", d: "allow" });
    const grep = gate("g1");
    expect(grep.reply0).toBeUndefined();
    expect(h.snap.approvals[0]?.reasons).toContain("batchChange");
    // The write ran: the same read in the next message passes on its own again.
    h.emit(toolEnd("w1", "write", "ok"));
    const next = batch(h, [{ id: "g2", name: "grep", args: { pattern: "KEY", path: "src" } }]);
    expect(next("g2").reply0).toEqual({ t: "gateReply", d: "allow" });
  });

  it("a shell line the user allowed holds back a read-only shell line of the same message", async () => {
    const h = await createHarness();
    const gate = batch(h, [
      { id: "b1", name: "bash", args: { command: "git checkout feature" } },
      { id: "b2", name: "bash", args: { command: "ls -la" } },
    ]);
    const first = gate("b1");
    await h.intent({ kind: "approval.resolve", id: h.snap.approvals[0]?.id ?? "", decision: "allow" });
    expect(first.reply0).toMatchObject({ d: "allow" });
    const second = gate("b2");
    expect(second.reply0).toBeUndefined();
    expect(h.snap.approvals[0]?.reasons).toContain("batchChange");
  });

  it("controls: an ordinary edit and a read-only line hold nothing back", async () => {
    const h = await createHarness();
    await h.intent({ kind: "mode.set", mode: "acceptEdits" });
    const gate = batch(h, [
      { id: "w1", name: "write", args: { path: "src/a.ts", content: "x" } },
      { id: "b1", name: "bash", args: { command: "ls -la" } },
      { id: "b2", name: "bash", args: { command: "cat README.md" } },
    ]);
    expect(gate("w1").reply0).toMatchObject({ d: "allow" });
    expect(gate("b1").reply0).toMatchObject({ d: "allow" });
    expect(gate("b2").reply0).toMatchObject({ d: "allow" });
    expect(h.snap.approvals).toEqual([]);
  });
});
