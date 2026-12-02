import { assistantRow, userRow } from "@shared/protocol/fixtures";
import type { NoticeRowVM, RowVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { carryNotices, isHostNotice } from "./notices";
import { assistantEntry, userEntry } from "./testing/events";

function notice(id: string, code: NoticeRowVM["code"], entryId?: string): NoticeRowVM {
  return { kind: "notice", id, level: "info", code, ...(entryId ? { entryId } : {}) };
}

function withEntry<T extends RowVM>(row: T, entryId: string, ts?: number): T {
  return { ...row, entryId, ...(ts !== undefined ? { ts } : {}) };
}

const ids = (rows: readonly RowVM[]) => rows.map((row) => row.id);

describe("carryNotices", () => {
  const rebuilt = [
    withEntry(userRow("e:u1", "first"), "u1"),
    withEntry(assistantRow("e:a1", []), "a1"),
    withEntry(userRow("e:u2", "second"), "u2"),
    withEntry(assistantRow("e:a2", []), "a2"),
  ];

  it("puts each host notice after the entry it followed", () => {
    const previous = [
      notice("n0", "modeChanged"),
      withEntry(userRow("l:1", "first"), "u1"),
      withEntry(assistantRow("l:2", []), "a1"),
      notice("n1", "modeChanged"),
      notice("n2", "rewound"),
      withEntry(userRow("l:3", "second"), "u2"),
      withEntry(assistantRow("l:4", []), "a2"),
      notice("n3", "interrupted"),
    ];
    expect(ids(carryNotices(previous, rebuilt, [], true))).toEqual([
      "n0",
      "e:u1",
      "e:a1",
      "n1",
      "n2",
      "e:u2",
      "e:a2",
      "n3",
    ]);
  });

  it("recognizes rows that had no entry yet by their message time", () => {
    const entries = [userEntry("u1", null, "first", 100), assistantEntry("a1", "u1", [], { timestamp: 200 })];
    const previous: RowVM[] = [
      { ...userRow("l:1", "first"), ts: 100 },
      { ...assistantRow("l:2", []), ts: 200 },
      { ...assistantRow("l:3", []), ts: 300 }, // never persisted
      notice("n1", "interrupted"),
    ];
    const rows = [withEntry(userRow("e:u1", "first"), "u1"), withEntry(assistantRow("e:a1", []), "a1")];
    expect(ids(carryNotices(previous, rows, entries, true))).toEqual(["e:u1", "e:a1", "n1"]);
  });

  it("drops notices whose entry is not shown (another branch, an older page)", () => {
    const previous = [withEntry(userRow("l:1", "x"), "gone"), notice("n1", "rewound"), notice("n0", "modeChanged")];
    expect(ids(carryNotices(previous, rebuilt, [], true))).toEqual(ids(rebuilt));
    expect(ids(carryNotices([notice("n0", "modeChanged"), ...rebuilt], rebuilt, [], false))).toEqual(ids(rebuilt));
  });

  it("leaves model and thinking notices to their entries", () => {
    expect(isHostNotice(notice("n", "modelChanged"))).toBe(false);
    expect(isHostNotice(notice("n", "thinkingChanged"))).toBe(false);
    expect(isHostNotice(notice("n", "modeChanged", "e1"))).toBe(false);
    expect(isHostNotice(notice("n", "bridgeMissing"))).toBe(true);
  });
});
