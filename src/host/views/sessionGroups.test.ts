import { describe, expect, it } from "vitest";
import {
  activityOf,
  chatOf,
  dateGroupOf,
  expandedGroup,
  groupByDate,
  groupByProject,
  openChatsSignature,
  searchList,
} from "./sessionGroups";
import type { SessionSummary } from "./sessionSummary";
import { sessionTitle } from "./sessionSummary";

// A fixed clock in local time, so the test does not depend on the time zone.
const NOW = new Date(2026, 11, 2, 15, 30); // Wed 2 Dec 2026, 15:30
const at = (day: number, hour = 12, month = 11) => new Date(2026, month, day, hour).getTime();

function summary(id: string, updated: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { file: `/s/${id}.jsonl`, id, cwd: "/w", created: updated, updated, messageCount: 1, ...extra };
}

describe("date groups", () => {
  it("uses local calendar days", () => {
    expect(dateGroupOf(at(2, 0), NOW)).toBe("today");
    expect(dateGroupOf(at(2, 23), NOW)).toBe("today"); // later today (clock skew) is still today
    expect(dateGroupOf(new Date(2026, 11, 1, 23, 59).getTime(), NOW)).toBe("yesterday");
    expect(dateGroupOf(at(1, 0), NOW)).toBe("yesterday");
    expect(dateGroupOf(at(30, 23, 10), NOW)).toBe("last7");
    expect(dateGroupOf(at(26, 0, 10), NOW)).toBe("last7");
    expect(dateGroupOf(at(25, 23, 10), NOW)).toBe("older");
  });

  it("returns non-empty groups in order, newest first inside each", () => {
    const sessions = [
      summary("old", at(1, 12, 9)),
      summary("today-early", at(2, 9)),
      summary("yesterday", at(1, 10)),
      summary("today-late", at(2, 14)),
    ];
    const buckets = groupByDate(sessions, NOW);
    expect(buckets.map((b) => [b.group, b.sessions.map((s) => s.id)])).toEqual([
      ["today", ["today-late", "today-early"]],
      ["yesterday", ["yesterday"]],
      ["older", ["old"]],
    ]);
    expect(expandedGroup(buckets)).toBe("today");
    expect(expandedGroup(groupByDate([summary("y", at(1))], NOW))).toBe("yesterday");
    expect(expandedGroup([])).toBeUndefined();
  });
});

describe("projects, activity, search", () => {
  it("groups other projects by cwd, the most recent project first", () => {
    const buckets = groupByProject([
      summary("a1", 1, { cwd: "/a" }),
      summary("b1", 3, { cwd: "/b" }),
      summary("a2", 2, { cwd: "/a/" }),
    ]);
    expect(buckets.map((b) => [b.cwd, b.sessions.map((s) => s.id)])).toEqual([
      ["/b", ["b1"]],
      ["/a/", ["a2", "a1"]],
    ]);
  });

  it("compares folders like Pi on Windows (case), and stays fast with many projects", () => {
    const win = groupByProject(
      [summary("a1", 1, { cwd: "C:\\Work\\A" }), summary("a2", 2, { cwd: "c:\\work\\a\\" })],
      "win32",
    );
    expect(win.map((b) => b.sessions.map((s) => s.id))).toEqual([["a2", "a1"]]);
    const many = Array.from({ length: 20_000 }, (_, i) => summary(`s${i}`, i, { cwd: `/p/${i % 1_000}` }));
    const started = performance.now();
    const buckets = groupByProject(many);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(buckets).toHaveLength(1_000);
    expect(buckets[0]?.cwd).toBe("/p/999");
    expect(buckets[0]?.sessions).toHaveLength(20);
  });

  it("marks sessions open in a chat, and running when the chat works", () => {
    const chats = [
      { key: "k1", file: "/s/one.jsonl", busy: false },
      { key: "k2", file: "/s/two.jsonl", busy: true },
      { key: "k3", file: undefined, busy: true },
    ];
    expect(activityOf("/s/one.jsonl", chats)).toBe("open");
    expect(activityOf("/s/two.jsonl", chats)).toBe("running");
    expect(activityOf("/s/three.jsonl", chats)).toBe("closed");
    expect(chatOf("/s/two.jsonl", chats)?.key).toBe("k2");
    expect(openChatsSignature(chats)).toBe("/s/one.jsonl|0\n/s/two.jsonl|1");
  });

  it("lists project sessions before other projects, without duplicates", () => {
    const p = [summary("p1", 1), summary("p2", 5)];
    const o = [summary("o1", 9), summary("p1", 1)];
    expect(searchList(p, o).map((item) => [item.session.id, item.other])).toEqual([
      ["p2", false],
      ["p1", false],
      ["o1", true],
    ]);
    expect(searchList(p, undefined)).toHaveLength(2);
  });

  it("titles a session by its name, else its first message on one line", () => {
    expect(sessionTitle({ name: "auth refactor", firstMessage: "x" })).toBe("auth refactor");
    expect(sessionTitle({ firstMessage: "fix\n  the   token refresh" })).toBe("fix the token refresh");
    expect(sessionTitle({ firstMessage: "a".repeat(100) }, 10)).toBe(`${"a".repeat(9)}…`);
    expect(sessionTitle({})).toBeUndefined();
  });
});
