import { describe, expect, it } from "vitest";
import {
  applyBatch,
  applyDelta,
  applyDeltas,
  checkBatch,
  coalesceDeltas,
  type DeltaIssue,
  findRow,
  findTool,
  trimTail,
  type UiDelta,
} from "./delta";
import {
  approval,
  assistantRow,
  inlineText,
  readySnapshot,
  textBlock,
  thinkingBlock,
  toolBlock,
  toolCall,
  userRow,
} from "./fixtures/builders";
import { type AssistantRowVM, type ChatSnapshot, UI_LIMITS } from "./viewmodel";

function base(): ChatSnapshot {
  return readySnapshot("s1", {
    rows: [
      userRow("u1", "first question"),
      assistantRow("a1", [thinkingBlock("thinking…", false), textBlock("Hel", false)], { status: "streaming" }),
      userRow("u2", "second question"),
      assistantRow("a2", [
        toolBlock(
          toolCall("t1", "codemode", "codemode", {
            phase: "running",
            children: [toolCall("t1/1", "mcp__gh__search", "mcp", { phase: "running" })],
          }),
        ),
        toolBlock(toolCall("t2", "bash", "bash", { phase: "running", argsText: '{"command":"npm' })),
      ]),
    ],
  });
}

function collect(): { issues: DeltaIssue[]; report: (issue: DeltaIssue) => void } {
  const issues: DeltaIssue[] = [];
  return { issues, report: (issue) => issues.push(issue) };
}

function assistant(snapshot: ChatSnapshot, id: string): AssistantRowVM {
  const row = findRow(snapshot, id);
  if (row?.kind !== "assistant") throw new Error(`row ${id} is not an assistant row`);
  return row;
}

describe("applyDelta: rows", () => {
  it("row.add appends, or inserts before another row", () => {
    const s = base();
    const appended = applyDelta(s, { t: "row.add", row: userRow("u3", "third") });
    expect(appended.rows.map((r) => r.id)).toEqual(["u1", "a1", "u2", "a2", "u3"]);

    const inserted = applyDelta(s, { t: "row.add", row: userRow("u0", "zeroth"), before: "u1" });
    expect(inserted.rows.map((r) => r.id)).toEqual(["u0", "u1", "a1", "u2", "a2"]);
    expect(s.rows).toHaveLength(4);
  });

  it("row.add reports a duplicate id and an unknown anchor", () => {
    const s = base();
    const { issues, report } = collect();
    expect(applyDelta(s, { t: "row.add", row: userRow("u1", "again") }, report)).toBe(s);
    expect(applyDelta(s, { t: "row.add", row: userRow("u9", "x"), before: "nope" }, report)).toBe(s);
    expect(issues.map((i) => i.reason)).toEqual(["duplicateRow", "unknownRow"]);
  });

  it("row.replace swaps a row and may change its id", () => {
    const s = base();
    const next = applyDelta(s, { t: "row.replace", id: "u2", row: userRow("e:9f3c", "second question") });
    expect(next.rows.map((r) => r.id)).toEqual(["u1", "a1", "e:9f3c", "a2"]);
    const { issues, report } = collect();
    expect(applyDelta(s, { t: "row.replace", id: "u2", row: userRow("u1", "clash") }, report)).toBe(s);
    expect(issues[0]?.reason).toBe("duplicateRow");
  });

  it("row.patch merges fields, clears keys, and refuses id or kind", () => {
    const s = applyDelta(base(), { t: "row.patch", id: "u1", patch: { label: "start", entryId: "ab12cd34" } });
    expect(findRow(s, "u1")).toMatchObject({ label: "start", entryId: "ab12cd34", text: "first question" });

    const cleared = applyDelta(s, { t: "row.patch", id: "u1", patch: {}, clear: ["label"] });
    expect(findRow(cleared, "u1")).not.toHaveProperty("label");

    const { issues, report } = collect();
    const bad = { t: "row.patch", id: "u1", patch: { kind: "assistant" } } as unknown as UiDelta;
    expect(applyDelta(s, bad, report)).toBe(s);
    expect(applyDelta(s, { t: "row.patch", id: "u1", patch: {}, clear: ["id"] }, report)).toBe(s);
    expect(issues.map((i) => i.reason)).toEqual(["immutableField", "immutableField"]);
  });

  it("row.remove deletes a row", () => {
    const next = applyDelta(base(), { t: "row.remove", id: "u2" });
    expect(next.rows.map((r) => r.id)).toEqual(["u1", "a1", "a2"]);
  });

  it("rows.prepend puts older rows in front and updates the page", () => {
    const s = base();
    const older = [userRow("o1", "older 1"), assistantRow("o2", [textBlock("older answer")])];
    const next = applyDelta(s, { t: "rows.prepend", rows: older, page: { hasMoreBefore: true, hiddenBefore: 40 } });
    expect(next.rows.map((r) => r.id)).toEqual(["o1", "o2", "u1", "a1", "u2", "a2"]);
    expect(next.page).toEqual({ hasMoreBefore: true, hiddenBefore: 40 });
    // Existing rows keep their identity.
    expect(next.rows[2]).toBe(s.rows[0]);
  });

  it("rows.prepend skips rows that already exist and reports them", () => {
    const s = base();
    const { issues, report } = collect();
    const next = applyDelta(
      s,
      {
        t: "rows.prepend",
        rows: [userRow("o1", "older"), userRow("u1", "dup")],
        page: { hasMoreBefore: false, hiddenBefore: 0 },
      },
      report,
    );
    expect(next.rows.map((r) => r.id)).toEqual(["o1", "u1", "a1", "u2", "a2"]);
    expect(issues[0]?.reason).toBe("duplicateRow");
  });

  it("an unknown row id is a reported no-op for every row-targeted delta", () => {
    const s = base();
    const deltas: UiDelta[] = [
      { t: "row.replace", id: "nope", row: userRow("x", "x") },
      { t: "row.patch", id: "nope", patch: { label: "x" } },
      { t: "row.remove", id: "nope" },
      { t: "block.add", rowId: "nope", index: 0, block: textBlock("x") },
      { t: "block.text", rowId: "nope", index: 0, append: "x" },
      { t: "block.patch", rowId: "nope", index: 0, patch: { done: true } },
      { t: "tool.patch", rowId: "nope", toolId: "t1", patch: { phase: "done" } },
      { t: "tool.child", rowId: "nope", parentId: "t1", child: toolCall("c", "read", "read") },
    ];
    for (const delta of deltas) {
      const { issues, report } = collect();
      expect(applyDelta(s, delta, report)).toBe(s);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.reason).toBe("unknownRow");
      expect(issues[0]?.delta).toBe(delta);
    }
  });
});

describe("applyDelta: blocks", () => {
  it("block.add inserts a block", () => {
    const s = base();
    const next = applyDelta(s, { t: "block.add", rowId: "a1", index: 2, block: textBlock("more", false) });
    expect(assistant(next, "a1").blocks).toHaveLength(3);
    const { issues, report } = collect();
    expect(applyDelta(s, { t: "block.add", rowId: "a1", index: 5, block: textBlock("x") }, report)).toBe(s);
    expect(applyDelta(s, { t: "block.add", rowId: "u1", index: 0, block: textBlock("x") }, report)).toBe(s);
    expect(issues.map((i) => i.reason)).toEqual(["badIndex", "wrongRowKind"]);
  });

  it("block.text appends to a streaming block and can finish it", () => {
    let s = base();
    s = applyDelta(s, { t: "block.text", rowId: "a1", index: 1, append: "lo, " });
    s = applyDelta(s, { t: "block.text", rowId: "a1", index: 1, append: "world", done: true });
    expect(assistant(s, "a1").blocks[1]).toEqual({ kind: "text", text: "Hello, world", done: true });
    // Thinking blocks stream the same way.
    s = applyDelta(s, { t: "block.text", rowId: "a1", index: 0, append: " more" });
    expect(assistant(s, "a1").blocks[0]).toMatchObject({ kind: "thinking", text: "thinking… more", done: false });
  });

  it("block.text reports a missing block and a non-text block", () => {
    const s = base();
    const { issues, report } = collect();
    expect(applyDelta(s, { t: "block.text", rowId: "a1", index: 7, append: "x" }, report)).toBe(s);
    expect(applyDelta(s, { t: "block.text", rowId: "a2", index: 0, append: "x" }, report)).toBe(s);
    expect(issues.map((i) => i.reason)).toEqual(["unknownBlock", "wrongBlockKind"]);
  });

  it("block.patch finalizes a block and can replace its text", () => {
    let s = base();
    s = applyDelta(s, { t: "block.patch", rowId: "a1", index: 0, patch: { done: true, ms: 1200, estTokens: 30 } });
    expect(assistant(s, "a1").blocks[0]).toEqual({
      kind: "thinking",
      text: "thinking…",
      done: true,
      ms: 1200,
      estTokens: 30,
    });
    s = applyDelta(s, { t: "block.patch", rowId: "a1", index: 1, patch: { text: "Hello!", done: true } });
    expect(assistant(s, "a1").blocks[1]).toEqual({ kind: "text", text: "Hello!", done: true });
    const { issues, report } = collect();
    expect(applyDelta(s, { t: "block.patch", rowId: "a2", index: 0, patch: { done: true } }, report)).toBe(s);
    expect(issues[0]?.reason).toBe("wrongBlockKind");
  });
});

describe("applyDelta: tools", () => {
  it("tool.patch merges, clears, appends arguments and terminal output, in that order", () => {
    let s = base();
    s = applyDelta(s, { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: ' test"}' });
    expect(findTool(assistant(s, "a2"), "t2")?.argsText).toBe('{"command":"npm test"}');

    s = applyDelta(s, {
      t: "tool.patch",
      rowId: "a2",
      toolId: "t2",
      patch: { args: { command: "npm test" }, title: "npm test", approvalId: "ap1", phase: "approval" },
    });
    s = applyDelta(s, {
      t: "tool.patch",
      rowId: "a2",
      toolId: "t2",
      patch: { phase: "running", t0: 10 },
      clear: ["approvalId"],
      appendTail: "> app@1.0.0 test\n",
    });
    s = applyDelta(s, { t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: "PASS src/a.test.ts\n" });
    const call = findTool(assistant(s, "a2"), "t2");
    expect(call).toMatchObject({ phase: "running", title: "npm test", t0: 10 });
    expect(call).not.toHaveProperty("approvalId");
    expect(call?.preview).toEqual({ t: "terminal", tail: "> app@1.0.0 test\nPASS src/a.test.ts\n" });

    s = applyDelta(s, {
      t: "tool.patch",
      rowId: "a2",
      toolId: "t2",
      patch: {
        phase: "done",
        t1: 900,
        result: { body: inlineText("ok"), isError: false, estTokens: 12, meta: { exitCode: 0 } },
      },
    });
    expect(findTool(assistant(s, "a2"), "t2")?.result?.meta?.exitCode).toBe(0);
  });

  it("tool.patch bounds the terminal tail", () => {
    const big = `${"x".repeat(200)}\n`.repeat(400);
    const s = applyDelta(base(), { t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: big });
    const preview = findTool(assistant(s, "a2"), "t2")?.preview;
    expect(preview?.t).toBe("terminal");
    if (preview?.t === "terminal") {
      expect(preview.tail.length).toBeLessThanOrEqual(UI_LIMITS.terminalTailChars);
      expect(preview.tail.startsWith("x")).toBe(true);
      expect(preview.tail.endsWith("\n")).toBe(true);
    }
  });

  it("tool.patch reaches nested calls and leaves siblings untouched", () => {
    const s = base();
    const next = applyDelta(s, { t: "tool.patch", rowId: "a2", toolId: "t1/1", patch: { phase: "done" } });
    expect(findTool(assistant(next, "a2"), "t1/1")?.phase).toBe("done");
    expect(findTool(assistant(next, "a2"), "t1")?.phase).toBe("running");
    // The sibling tool block keeps its identity.
    expect(assistant(next, "a2").blocks[1]).toBe(assistant(s, "a2").blocks[1]);
  });

  it("tool.child adds a nested call, or replaces one with the same id", () => {
    let s = base();
    s = applyDelta(s, { t: "tool.child", rowId: "a2", parentId: "t1", child: toolCall("t1/2", "read", "read") });
    expect(findTool(assistant(s, "a2"), "t1")?.children?.map((c) => c.id)).toEqual(["t1/1", "t1/2"]);
    s = applyDelta(s, {
      t: "tool.child",
      rowId: "a2",
      parentId: "t1",
      child: toolCall("t1/1", "mcp__gh__search", "mcp", { phase: "error" }),
    });
    expect(findTool(assistant(s, "a2"), "t1/1")?.phase).toBe("error");
    expect(findTool(assistant(s, "a2"), "t1")?.children).toHaveLength(2);
    // A tool without children gets its first child.
    s = applyDelta(s, { t: "tool.child", rowId: "a2", parentId: "t2", child: toolCall("t2/1", "ls", "ls") });
    expect(findTool(assistant(s, "a2"), "t2/1")?.name).toBe("ls");
  });

  it("an unknown tool id is a reported no-op, and the id cannot be patched", () => {
    const s = base();
    const { issues, report } = collect();
    expect(applyDelta(s, { t: "tool.patch", rowId: "a2", toolId: "nope", patch: { phase: "done" } }, report)).toBe(s);
    expect(
      applyDelta(s, { t: "tool.child", rowId: "a2", parentId: "nope", child: toolCall("c", "ls", "ls") }, report),
    ).toBe(s);
    const bad = { t: "tool.patch", rowId: "a2", toolId: "t2", patch: { id: "other" } } as unknown as UiDelta;
    expect(applyDelta(s, bad, report)).toBe(s);
    expect(issues.map((i) => i.reason)).toEqual(["unknownTool", "unknownTool", "immutableField"]);
  });
});

describe("applyDelta: top-level fields", () => {
  it("set replaces a field and leaves rows identical", () => {
    const s = base();
    const pending = [approval("ap1", "t2", "bash", "npm test", { command: "npm test" })];
    let next = applyDelta(s, { t: "set", key: "approvals", value: pending });
    next = applyDelta(next, { t: "set", key: "run", value: { phase: "awaitingApproval", since: 5 } });
    next = applyDelta(next, { t: "set", key: "mode", value: "plan" });
    next = applyDelta(next, { t: "set", key: "model", value: null });
    expect(next.approvals).toBe(pending);
    expect(next.run.phase).toBe("awaitingApproval");
    expect(next.mode).toBe("plan");
    expect(next.model).toBeNull();
    expect(next.rows).toBe(s.rows);
    expect(s.mode).toBe("ask");
  });

  it("unset removes an optional field", () => {
    const withPlan = applyDelta(base(), { t: "set", key: "plan", value: { rowId: "a1", markdown: "1. do it" } });
    expect(withPlan.plan?.rowId).toBe("a1");
    const without = applyDelta(withPlan, { t: "unset", key: "plan" });
    expect(without).not.toHaveProperty("plan");
    // Unsetting something that is not set changes nothing.
    expect(applyDelta(without, { t: "unset", key: "onboarding" })).toBe(without);
  });
});

describe("structural sharing", () => {
  it("only the touched row and block change identity", () => {
    const s = base();
    const next = applyDelta(s, { t: "block.text", rowId: "a1", index: 1, append: "lo" });
    expect(next).not.toBe(s);
    expect(next.rows).not.toBe(s.rows);
    expect(next.rows[0]).toBe(s.rows[0]);
    expect(next.rows[1]).not.toBe(s.rows[1]);
    expect(next.rows[2]).toBe(s.rows[2]);
    expect(next.rows[3]).toBe(s.rows[3]);
    expect(assistant(next, "a1").blocks[0]).toBe(assistant(s, "a1").blocks[0]);
    expect(next.queue).toBe(s.queue);
    expect(next.model).toBe(s.model);
  });

  it("never mutates the input snapshot", () => {
    const s = base();
    const frozen = JSON.stringify(s);
    applyDeltas(s, [
      { t: "row.add", row: userRow("u3", "x") },
      { t: "block.text", rowId: "a1", index: 1, append: "lo" },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: "x", appendTail: "y" },
      { t: "row.remove", id: "u1" },
      { t: "set", key: "mode", value: "auto" },
    ]);
    expect(JSON.stringify(s)).toBe(frozen);
  });

  it("applyDeltas equals applying one by one, and an all-no-op batch returns the same object", () => {
    const deltas: UiDelta[] = [
      { t: "block.text", rowId: "a1", index: 1, append: "lo" },
      { t: "block.text", rowId: "a1", index: 1, append: ", world", done: true },
      { t: "row.patch", id: "a1", patch: { status: "stop" } },
      { t: "row.add", row: userRow("u3", "next") },
      { t: "set", key: "run", value: { phase: "idle", since: 9 } },
    ];
    const s = base();
    const oneByOne = deltas.reduce((acc, delta) => applyDelta(acc, delta), s);
    expect(applyDeltas(s, deltas)).toEqual(oneByOne);
    expect(applyDeltas(s, [{ t: "row.remove", id: "nope" }])).toBe(s);
    expect(applyDeltas(s, [])).toBe(s);
  });
});

describe("batches", () => {
  it("checkBatch classifies a batch against the current revision", () => {
    expect(checkBatch(5, { from: 5, to: 6 })).toBe("apply");
    expect(checkBatch(5, { from: 5, to: 9 })).toBe("apply");
    expect(checkBatch(5, { from: 3, to: 5 })).toBe("duplicate");
    expect(checkBatch(5, { from: 2, to: 4 })).toBe("duplicate");
    expect(checkBatch(5, { from: 6, to: 7 })).toBe("gap");
    expect(checkBatch(5, { from: 4, to: 7 })).toBe("gap");
  });

  it("applyBatch advances seq only when the batch fits", () => {
    const s = { ...base(), seq: 5 };
    const applied = applyBatch(s, { from: 5, to: 6, deltas: [{ t: "set", key: "mode", value: "auto" }] });
    expect(applied.status).toBe("apply");
    expect(applied.snapshot.seq).toBe(6);
    expect(applied.snapshot.mode).toBe("auto");

    const duplicate = applyBatch(applied.snapshot, {
      from: 5,
      to: 6,
      deltas: [{ t: "set", key: "mode", value: "plan" }],
    });
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.snapshot).toBe(applied.snapshot);

    const gap = applyBatch(applied.snapshot, { from: 8, to: 9, deltas: [] });
    expect(gap.status).toBe("gap");
    expect(gap.snapshot).toBe(applied.snapshot);
  });
});

describe("coalesceDeltas", () => {
  it("merges streaming appends and keeps the last set per key", () => {
    const deltas: UiDelta[] = [
      { t: "set", key: "run", value: { phase: "thinking", since: 1 } },
      { t: "block.text", rowId: "a1", index: 1, append: "l" },
      { t: "block.text", rowId: "a1", index: 1, append: "o" },
      { t: "block.text", rowId: "a1", index: 0, append: "!" },
      { t: "block.text", rowId: "a1", index: 1, append: "!", done: true },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: " te" },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: 'st"}', appendTail: "out\n" },
      { t: "tool.patch", rowId: "a2", toolId: "t2", patch: { phase: "done" } },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: "late\n" },
      { t: "set", key: "plan", value: { rowId: "a1", markdown: "p" } },
      { t: "set", key: "run", value: { phase: "generating", since: 2 } },
      { t: "unset", key: "plan" },
    ];
    const merged = coalesceDeltas(deltas);
    expect(merged.length).toBeLessThan(deltas.length);
    expect(merged.filter((d) => d.t === "set" || d.t === "unset")).toHaveLength(2);
    expect(merged.filter((d) => d.t === "block.text")).toHaveLength(3);
    expect(merged.filter((d) => d.t === "tool.patch")).toHaveLength(3);
    const s = base();
    expect(applyDeltas(s, merged)).toEqual(applyDeltas(s, deltas));
  });

  it("does not merge a patch that sets or clears fields", () => {
    const deltas: UiDelta[] = [
      { t: "tool.patch", rowId: "a2", toolId: "t2", patch: { phase: "approval", approvalId: "ap1" } },
      { t: "tool.patch", rowId: "a2", toolId: "t2", clear: ["approvalId"], patch: { phase: "running" } },
    ];
    expect(coalesceDeltas(deltas)).toEqual(deltas);
  });

  // Correctness review F17: the tail is trimmed after each append, so merged appends could cut elsewhere.
  it("never merges two terminal appends, so the trimmed tail matches the one built delta by delta", () => {
    const max = UI_LIMITS.terminalTailChars;
    const chunk1 = `aa\nbbb\ncc\n${"d".repeat(max - 7)}`; // fills the tail; a newline sits just after the cut
    const deltas: UiDelta[] = [
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: chunk1 },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: "eeee" },
    ];
    expect(coalesceDeltas(deltas)).toEqual(deltas);
    const s = base();
    expect(applyDeltas(s, coalesceDeltas(deltas))).toEqual(applyDeltas(s, deltas));
    // An argument append still merges into a neighbouring tail append.
    const mixed: UiDelta[] = [
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: "x" },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: "y" },
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: "z" },
    ];
    expect(coalesceDeltas(mixed)).toEqual([
      { t: "tool.patch", rowId: "a2", toolId: "t2", appendArgs: "xz", appendTail: "y" },
    ]);
  });

  it("keeps the trimmed tail identical under realistic bursts of output (fuzz)", () => {
    let seed = 11;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    let direct = base();
    let coalesced = base();
    for (let b = 0; b < 600; b++) {
      const batch: UiDelta[] = [];
      for (let i = 0, n = 2 + rnd(4); i < n; i++) {
        let chunk = "";
        for (let j = 0, l = 1 + rnd(3); j < l; j++) chunk += `${"x".repeat(rnd(80 + (b % 7) * 400))}\n`;
        batch.push({ t: "tool.patch", rowId: "a2", toolId: "t2", appendTail: chunk });
      }
      direct = applyDeltas(direct, batch);
      coalesced = applyDeltas(coalesced, coalesceDeltas(batch));
      expect(coalesced).toEqual(direct);
    }
  });
});

describe("trimTail", () => {
  it("keeps short text and cuts long text at a line start", () => {
    expect(trimTail("abc", 10)).toBe("abc");
    expect(trimTail("line1\nline2\nline3\n", 9)).toBe("line3\n");
    expect(trimTail("x".repeat(5000), 100)).toHaveLength(100);
  });
});
