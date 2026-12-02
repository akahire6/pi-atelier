import { assistantRow, textBlock, toolBlock, toolCall, userRow } from "@shared/protocol/fixtures";
import type { RowVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { groupTurns, isRowShown, rowsPrepended, sameToolRefs, toolRefsOf, userRowAppended } from "./turns";

const hidden: RowVM = { kind: "custom", id: "x", customType: "memo", text: "secret", display: false };
const rows: RowVM[] = [
  { kind: "system", id: "sys", sections: [], toolsAdded: [], toolsRemoved: [] },
  userRow("u1", "one"),
  assistantRow("a1", [toolBlock(toolCall("t1", "read", "read")), textBlock("ok")]),
  hidden,
  userRow("u2", "two"),
  assistantRow("a2", [toolBlock(toolCall("t2", "bash", "bash"))]),
  assistantRow("a3", [toolBlock(toolCall("t3", "edit", "edit")), textBlock("done")]),
];

describe("turns", () => {
  it("starts a turn at every user row and keeps leading rows together", () => {
    const turns = groupTurns(rows, "standard");
    expect(turns.map((t) => t.key)).toEqual(["sys", "u1", "u2"]);
    expect(turns[1]?.rows.map((r) => r.id)).toEqual(["u1", "a1"]);
  });

  it("hides display:false custom messages except in verbose", () => {
    expect(isRowShown(hidden, "focus")).toBe(false);
    expect(isRowShown(hidden, "standard")).toBe(false);
    expect(isRowShown(hidden, "verbose")).toBe(true);
    expect(groupTurns(rows, "verbose")[1]?.rows.map((r) => r.id)).toEqual(["u1", "a1", "x"]);
  });

  it("collects a turn's tool calls across its assistant rows", () => {
    const turn = groupTurns(rows, "focus")[2];
    const refs = toolRefsOf(turn?.rows ?? []);
    expect(refs.map((r) => [r.call.id, r.rowId])).toEqual([
      ["t2", "a2"],
      ["t3", "a3"],
    ]);
    expect(sameToolRefs(refs, toolRefsOf(turn?.rows ?? []))).toBe(true);
  });

  it("detects sending and prepending", () => {
    expect(userRowAppended(rows.slice(0, 3), rows.slice(0, 5))).toBe(true);
    expect(userRowAppended(rows.slice(0, 5), rows.slice(0, 6))).toBe(false);
    expect(rowsPrepended(rows.slice(4), rows)).toBe(true);
    expect(rowsPrepended(rows.slice(0, 4), rows)).toBe(false);
  });
});
