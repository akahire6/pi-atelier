// Transcript rows across reconciliation and reloads, regressions from the correctness review (2026-12-02):
// F7 (a steer's rewind point is when it was delivered) and F13 (host notices keep their place and their session).

import type { AgentMessage, SessionEntry } from "@shared/protocol/pi-rpc";
import type { RowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assistantEntry,
  assistantMessage,
  ev,
  messageEnd,
  messageEntry,
  messageStart,
  userEntry,
  userMessage,
} from "./testing/events";
import { makeHello } from "./testing/fakes";
import { createHarness, type Harness, NOW } from "./testing/harness";

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

/** A message entry as Pi appends it: its own `timestamp` is when it was written. */
function entryAt(id: string, parentId: string | null, message: AgentMessage, writtenAt: number): SessionEntry {
  return { type: "message", id, parentId, timestamp: new Date(writtenAt).toISOString(), message } as SessionEntry;
}

function brief(rows: readonly RowVM[]): string[] {
  return rows.map((row) => (row.kind === "notice" ? `notice:${row.code}` : `${row.kind}:${row.entryId ?? "live"}`));
}

describe("F7: the rewind point of a queued message", () => {
  it("is when Pi delivered it (the entry's time), live and after a reload", async () => {
    const h = await createHarness();
    await h.intent({ kind: "send", text: "First", delivery: "auto" });
    h.emit(ev.agentStart(), ev.turnStart());
    const u1 = userMessage("First", Date.now());
    h.emit(messageStart(u1), messageEnd(u1));
    await vi.advanceTimersByTimeAsync(1_000);
    // Steered while the first turn runs: Pi creates the message now…
    await h.intent({ kind: "send", text: "Second", delivery: "steer" });
    const queuedAt = Date.now();
    const u2 = userMessage("Second", queuedAt);
    h.emit(ev.queue(["Second"], []));
    await vi.advanceTimersByTimeAsync(5_000);
    // …and delivers it after the first turn's edits.
    const deliveredAt = Date.now();
    h.emit(ev.queue([], []), messageStart(u2), messageEnd(u2));
    const a1 = assistantMessage([{ type: "text", text: "done" }], { timestamp: deliveredAt + 10 });
    h.conn.entries.push(
      entryAt("e1", null, u1, u1.timestamp as number),
      entryAt("e2", "e1", u2, deliveredAt),
      entryAt("e3", "e2", a1, deliveredAt + 20),
    );
    h.conn.leafId = "e3";
    h.emit(ev.turnEnd(a1));
    await h.settle();
    const row = h.rows().find((r) => r.kind === "user" && r.text === "Second");
    expect(row).toMatchObject({ entryId: "e2", via: "steer", ts: deliveredAt });
    expect(row?.ts).not.toBe(queuedAt);

    const entries = [...h.conn.entries];
    h.launcher.options.setup = (connection) => {
      connection.entries.push(...entries);
      connection.leafId = "e3";
    };
    await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(h.rows().find((r) => r.kind === "user" && r.text === "Second")?.ts).toBe(deliveredAt);
  });
});

describe("F13: host notices", () => {
  async function twoTurns(h: Harness): Promise<void> {
    await h.intent({ kind: "mode.set", mode: "auto" });
    await h.intent({ kind: "send", text: "second", delivery: "auto" });
    h.emit(ev.agentStart(), ev.turnStart());
    const u2 = userMessage("second", Date.now());
    h.emit(messageStart(u2), messageEnd(u2));
    const final = h.assistant([{ type: "text", text: "two" }], { timestamp: Date.now() + 1 });
    h.conn.entries.push(messageEntry("u2", "a1", u2), messageEntry("a2", "u2", final));
    h.conn.leafId = "a2";
    h.emit(ev.turnEnd(final), ev.agentEnd(), ev.settled());
    await h.settle();
  }

  const firstTurn = (connection: { entries: SessionEntry[]; leafId: string | null }) => {
    connection.entries.push(
      userEntry("u1", null, "first", NOW - 10_000),
      assistantEntry("a1", "u1", [{ type: "text", text: "one" }], { timestamp: NOW - 9_000 }),
    );
    connection.leafId = "a1";
  };

  it("keep their place after a reload (restart)", async () => {
    const h = await createHarness({
      setup: (connection, index) => {
        if (index === 0) firstTurn(connection);
      },
    });
    await twoTurns(h);
    const before = brief(h.rows());
    expect(before).toEqual(["user:u1", "assistant:a1", "notice:modeChanged", "user:u2", "assistant:a2"]);
    const entries = [...h.conn.entries];
    h.launcher.options.setup = (connection) => {
      connection.entries.push(...entries);
      connection.leafId = "a2";
    };
    await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(brief(h.rows())).toEqual(before);
    h.expectMirrored();
  });

  it("stay after the rows of a turn that was not reconciled yet when Pi died", async () => {
    const h = await createHarness({ setup: (connection, index) => index === 0 && firstTurn(connection) });
    await h.intent({ kind: "mode.set", mode: "auto" });
    await h.intent({ kind: "send", text: "second", delivery: "auto" });
    h.emit(ev.agentStart(), ev.turnStart());
    const u2 = userMessage("second", Date.now());
    h.emit(messageStart(u2), messageEnd(u2));
    h.conn.entries.push(messageEntry("u2", "a1", u2));
    h.conn.leafId = "u2";
    const entries = [...h.conn.entries];
    h.conn.crash();
    await h.settle();
    expect(brief(h.rows())).toEqual([
      "user:u1",
      "assistant:a1",
      "notice:modeChanged",
      "user:live",
      "notice:interrupted",
    ]);
    h.launcher.options.setup = (connection) => {
      connection.entries.push(...entries);
      connection.leafId = "u2";
    };
    await h.intent({ kind: "process.restart" });
    await h.settle();
    expect(brief(h.rows())).toEqual(["user:u1", "assistant:a1", "notice:modeChanged", "user:u2", "notice:interrupted"]);
  });

  it("are dropped when another session is loaded (fork, new, switch)", async () => {
    const h = await createHarness({ setup: (connection, index) => index === 0 && firstTurn(connection) });
    await twoTurns(h);
    expect(brief(h.rows())).toContain("notice:modeChanged");
    // Pi switched to another session: a new hello with another id.
    h.conn.state.sessionId = "s2";
    h.conn.entries.splice(0, h.conn.entries.length, userEntry("x1", null, "other", NOW - 5_000));
    h.conn.leafId = "x1";
    h.bridge.sayHello(makeHello({ sessionId: "s2", reason: "resume" }));
    await h.settle();
    expect(brief(h.rows())).toEqual(["user:x1"]);
    h.expectMirrored();
  });
});
