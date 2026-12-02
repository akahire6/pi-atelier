import { applyBatch, applyDeltas, type DeltaBatch, type UiDelta } from "@shared/protocol/delta";
import { assistantRow, readySnapshot, textBlock, toolBlock, toolCall, userRow } from "@shared/protocol/fixtures";
import { type ChatSnapshot, UI_LIMITS } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realClock } from "./clock";
import { mergePatches, SnapshotStore } from "./store";

const logger = { debug() {}, info() {}, warn() {}, error: vi.fn() };

function setup(initial: ChatSnapshot = readySnapshot("k", { rows: [assistantRow("a1", [textBlock("", false)])] })) {
  const store = new SnapshotStore(initial, { clock: realClock, logger });
  const batches: DeltaBatch[] = [];
  let invalidated = 0;
  store.onBatch((batch) => batches.push(batch));
  store.onInvalidated(() => {
    invalidated += 1;
  });
  return { store, batches, invalidated: () => invalidated };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  logger.error.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("SnapshotStore", () => {
  it("applies deltas immediately and emits one coalesced batch per interval", () => {
    const { store, batches } = setup();
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "Hel" }]);
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "lo" }]);
    expect(store.current.rows[0]).toMatchObject({ blocks: [{ text: "Hello" }] });
    expect(batches).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([
      { from: 0, to: 1, deltas: [{ t: "block.text", rowId: "a1", index: 0, append: "Hello" }] },
    ]);
    // The next batch waits until 33 ms after the previous one.
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "!" }]);
    vi.advanceTimersByTime(20);
    expect(batches).toHaveLength(1);
    vi.advanceTimersByTime(13);
    expect(batches).toHaveLength(2);
    expect(store.snapshot().seq).toBe(2);
  });

  it("flushes pending deltas before handing out a snapshot", () => {
    const { store, batches } = setup();
    let mirror = store.snapshot();
    store.onBatch((batch) => {
      mirror = applyBatch(mirror, batch).snapshot;
    });
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "x" }]);
    const snap = store.snapshot();
    expect(batches).toHaveLength(1);
    expect(snap.seq).toBe(1);
    expect(mirror).toEqual(snap);
  });

  it("withholds batches while hidden and asks for a snapshot on return", () => {
    const { store, batches, invalidated } = setup();
    const before = store.snapshot();
    store.setVisible(false);
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "hidden" }]);
    vi.advanceTimersByTime(500);
    expect(batches).toHaveLength(0);
    expect(invalidated()).toBe(0);
    // A stale mirror would see a gap rather than silently apply later batches.
    expect(store.current.seq).toBeGreaterThan(before.seq);
    store.setVisible(true);
    expect(invalidated()).toBe(1);
    const snap = store.snapshot();
    expect(snap.rows[0]).toMatchObject({ blocks: [{ text: "hidden" }] });
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "!" }]);
    vi.advanceTimersByTime(40);
    expect(batches[0]?.from).toBe(snap.seq);
  });

  it("drops queued deltas when hidden (they are in the snapshot already)", () => {
    const { store, batches, invalidated } = setup();
    store.apply([{ t: "block.text", rowId: "a1", index: 0, append: "a" }]);
    store.setVisible(false);
    vi.advanceTimersByTime(100);
    expect(batches).toHaveLength(0);
    store.setVisible(true);
    expect(invalidated()).toBe(1);
  });

  it("reset replaces the model, bumps the revision and invalidates", () => {
    const { store, invalidated } = setup();
    const before = store.snapshot().seq;
    store.reset({ ...store.current, rows: [userRow("u1", "hi")] });
    expect(invalidated()).toBe(1);
    expect(store.snapshot().seq).toBe(before + 1);
    expect(store.snapshot().rows).toHaveLength(1);
  });

  it("splits large batches", () => {
    const initial = readySnapshot("k", { rows: [] });
    const store = new SnapshotStore(initial, { clock: realClock, logger, maxBatchBytes: 200 });
    const batches: DeltaBatch[] = [];
    store.onBatch((b) => batches.push(b));
    const deltas: UiDelta[] = [];
    for (let i = 0; i < 5; i++) deltas.push({ t: "row.add", row: userRow(`u${i}`, "x".repeat(100)) });
    store.apply(deltas);
    store.flush();
    expect(batches.length).toBeGreaterThan(1);
    batches.forEach((batch, index) => {
      expect(batch.from).toBe(index);
      expect(batch.to).toBe(index + 1);
    });
    let mirror = initial;
    for (const batch of batches) mirror = applyBatch(mirror, batch).snapshot;
    expect(mirror).toEqual(store.snapshot());
  });

  // Correctness review F17: two terminal appends in one batch interval, the first one filling the tail.
  it("keeps the mirror's terminal tail equal to the host's when appends are batched", () => {
    const initial = readySnapshot("k", {
      rows: [
        assistantRow("a1", [
          toolBlock(toolCall("t1", "bash", "bash", { phase: "running", preview: { t: "terminal", tail: "" } })),
        ]),
      ],
    });
    const { store } = setup(initial);
    let mirror = store.snapshot();
    store.onBatch((batch) => {
      mirror = applyBatch(mirror, batch).snapshot;
    });
    const max = UI_LIMITS.terminalTailChars;
    store.apply([{ t: "tool.patch", rowId: "a1", toolId: "t1", appendTail: `aa\nbbb\ncc\n${"d".repeat(max - 7)}` }]);
    store.apply([{ t: "tool.patch", rowId: "a1", toolId: "t1", appendTail: "eeee" }]);
    vi.advanceTimersByTime(100);
    expect(mirror).toEqual(store.snapshot());
  });

  it("logs deltas that do not apply (a host bug)", () => {
    const { store } = setup();
    store.apply([{ t: "row.patch", id: "nope", patch: { label: "x" } }]);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe("mergePatches", () => {
  const base = readySnapshot("k", {
    rows: [
      userRow("u1", "hi", { label: "a" }),
      assistantRow("a1", [toolBlock(toolCall("t1", "bash", "bash", { meta: "m", approvalId: "ap1" }))]),
    ],
  });

  const cases: UiDelta[][] = [
    [
      { t: "row.patch", id: "u1", patch: { label: "b" } },
      { t: "row.patch", id: "u1", patch: { text: "x" }, clear: ["label"] },
    ],
    [
      { t: "row.patch", id: "u1", patch: { label: "b" }, clear: ["checkpoint"] },
      { t: "row.patch", id: "u1", patch: { label: "c" } },
    ],
    [
      { t: "row.patch", id: "u1", patch: {}, clear: ["label"] },
      { t: "row.patch", id: "u1", patch: { label: "back" } },
    ],
    [
      { t: "tool.patch", rowId: "a1", toolId: "t1", patch: { phase: "running" }, clear: ["approvalId"] },
      { t: "tool.patch", rowId: "a1", toolId: "t1", patch: { approvalId: "ap2" }, clear: ["meta"] },
    ],
    [
      { t: "tool.patch", rowId: "a1", toolId: "t1", patch: { phase: "running" } },
      { t: "tool.patch", rowId: "a1", toolId: "t1", appendArgs: "{}" },
      { t: "tool.patch", rowId: "a1", toolId: "t1", patch: { phase: "done" } },
    ],
  ];

  it.each(cases.map((c, i) => [i, c] as const))(
    "case %i gives the same result as the unmerged deltas",
    (_i, deltas) => {
      const merged = mergePatches(deltas);
      expect(merged.length).toBeLessThanOrEqual(deltas.length);
      expect(applyDeltas(base, merged)).toEqual(applyDeltas(base, deltas));
    },
  );
});
