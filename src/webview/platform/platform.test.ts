import type { UiDelta } from "@shared/protocol/delta";
import { assistantRow, readySnapshot, textBlock, userRow } from "@shared/protocol/fixtures";
import type { HostMsg } from "@shared/protocol/messages";
import { UI_SCHEMA } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestPlatform } from "./testing";

function deltas(sessionKey: string, from: number, to: number, list: UiDelta[]): HostMsg {
  return { type: "deltas", sessionKey, from, to, deltas: list };
}

const base = () =>
  readySnapshot("s1", {
    seq: 5,
    rows: [userRow("u1", "hello"), assistantRow("a1", [textBlock("Hi", false)], { status: "streaming" })],
  });

describe("platform: startup", () => {
  it("posts ready with the schema and starts in connecting", () => {
    const { platform, host } = createTestPlatform();
    expect(host.posted[0]).toEqual({ type: "ready", schema: UI_SCHEMA });
    expect(platform.store.getState().status).toBe("connecting");
  });

  it("reports the persisted session key in ready", () => {
    const { host } = createTestPlatform(null, { persisted: { sessionKey: "s1" } });
    expect(host.posted[0]).toEqual({ type: "ready", schema: UI_SCHEMA, sessionKey: "s1" });
  });

  it("ignores delta batches before the first snapshot", () => {
    const { platform, host } = createTestPlatform();
    host.emit(deltas("", 0, 1, [{ t: "set", key: "mode", value: "plan" }]));
    expect(platform.store.getState().snapshot.mode).toBe("ask");
    expect(host.postedOfType("resync")).toHaveLength(0);
  });
});

describe("platform: delta batches", () => {
  it("applies a batch that starts at the current seq and advances seq", () => {
    const { platform, host } = createTestPlatform(base());
    const before = platform.store.getState().snapshot;
    host.emit(deltas("s1", 5, 6, [{ t: "block.text", rowId: "a1", index: 0, append: " there" }]));
    const after = platform.store.getState().snapshot;
    expect(after.seq).toBe(6);
    const row = after.rows[1];
    expect(row?.kind === "assistant" && row.blocks[0]?.kind === "text" && row.blocks[0].text).toBe("Hi there");
    // Untouched rows keep their identity (React.memo relies on it).
    expect(after.rows[0]).toBe(before.rows[0]);
    expect(platform.store.getState().status).toBe("live");
  });

  it("ignores a duplicate batch", () => {
    const { platform, host } = createTestPlatform(base());
    const before = platform.store.getState().snapshot;
    host.emit(deltas("s1", 4, 5, [{ t: "set", key: "mode", value: "plan" }]));
    expect(platform.store.getState().snapshot).toBe(before);
    expect(host.postedOfType("resync")).toHaveLength(0);
  });

  it("asks for a resync on a gap and ignores batches until a snapshot arrives", () => {
    const { platform, host } = createTestPlatform(base());
    host.emit(deltas("s1", 6, 7, [{ t: "set", key: "mode", value: "plan" }]));
    expect(host.postedOfType("resync")).toEqual([expect.objectContaining({ type: "resync", reason: "gap" })]);
    expect(platform.store.getState().status).toBe("resyncing");

    // Even a batch that would fit is ignored while resyncing, and no second resync is posted.
    host.emit(deltas("s1", 5, 6, [{ t: "set", key: "mode", value: "plan" }]));
    expect(platform.store.getState().snapshot.mode).toBe("ask");
    host.emit(deltas("s1", 9, 10, []));
    expect(host.postedOfType("resync")).toHaveLength(1);

    host.emit({ type: "snapshot", snapshot: { ...base(), seq: 9, mode: "auto" } });
    expect(platform.store.getState().status).toBe("live");
    expect(platform.store.getState().snapshot.mode).toBe("auto");
    host.emit(deltas("s1", 9, 10, [{ t: "set", key: "mode", value: "plan" }]));
    expect(platform.store.getState().snapshot.mode).toBe("plan");
  });

  it("asks for a resync when a delta does not apply cleanly", () => {
    const { platform, host } = createTestPlatform(base());
    host.emit(deltas("s1", 5, 6, [{ t: "row.patch", id: "missing", patch: { label: "x" } }]));
    const resync = host.postedOfType("resync");
    expect(resync).toHaveLength(1);
    expect(resync[0]?.reason).toBe("issue");
    expect(resync[0]?.detail).toContain("unknownRow");
    expect(platform.store.getState().status).toBe("resyncing");
  });

  it("ignores a stray batch for another session", () => {
    const { platform, host } = createTestPlatform(base());
    host.emit(deltas("other", 5, 6, [{ t: "set", key: "mode", value: "plan" }]));
    expect(platform.store.getState().snapshot.mode).toBe("ask");
    expect(host.postedOfType("resync")).toHaveLength(0);
  });
});

describe("platform: snapshots", () => {
  it("replaces the snapshot and keeps local state for the same session", () => {
    const { platform, host } = createTestPlatform(base());
    platform.local.setExpanded("t1", true);
    platform.local.setScrollAnchor({ rowId: "u1", offset: 12 });
    const epoch = platform.store.getState().snapshotEpoch;
    host.emit({ type: "snapshot", snapshot: { ...base(), seq: 20 } });
    const state = platform.store.getState();
    expect(state.snapshot.seq).toBe(20);
    expect(state.snapshotEpoch).toBe(epoch + 1);
    expect(state.local.expanded).toEqual({ t1: true });
    expect(state.local.scrollAnchor).toEqual({ rowId: "u1", offset: 12 });
  });

  it("drops expansion state and the scroll anchor when the session changes, but keeps the draft", () => {
    const { platform, host } = createTestPlatform(base());
    platform.local.setExpanded("t1", true);
    platform.local.setScrollAnchor({ rowId: "u1", offset: 12 });
    platform.local.setDraft("half-typed");
    host.emit({ type: "snapshot", snapshot: readySnapshot("s2") });
    const local = platform.store.getState().local;
    expect(local.sessionKey).toBe("s2");
    expect(local.expanded).toEqual({});
    expect(local.scrollAnchor).toBeNull();
    expect(local.draft.text).toBe("half-typed");
  });

  it("refuses a snapshot with an unknown schema once", () => {
    const { platform, host } = createTestPlatform();
    const bad = { ...readySnapshot("s1"), schema: 99 } as unknown as ReturnType<typeof readySnapshot>;
    host.emit({ type: "snapshot", snapshot: bad });
    host.emit({ type: "snapshot", snapshot: bad });
    expect(platform.store.getState().status).toBe("connecting");
    expect(host.postedOfType("resync")).toEqual([expect.objectContaining({ reason: "schema" })]);
  });
});

describe("platform: config and ui actions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("patches config and theme from config messages", () => {
    const { platform, host } = createTestPlatform(base());
    host.emit({ type: "config", config: { density: "verbose" }, theme: "hcLight" });
    expect(platform.store.getState().config.density).toBe("verbose");
    expect(platform.store.getState().config.sendKey).toBe("enter");
    expect(platform.store.getState().theme).toBe("hcLight");
  });

  it("cycles density locally and persists it with pref.set", () => {
    const { platform, host } = createTestPlatform(base());
    host.emit({ type: "ui", action: { t: "cycleDensity" } });
    expect(platform.store.getState().config.density).toBe("verbose");
    expect(host.lastIntent("pref.set")?.intent).toEqual({ kind: "pref.set", key: "density", value: "verbose" });
    host.emit({ type: "ui", action: { t: "cycleDensity" } });
    expect(platform.store.getState().config.density).toBe("focus");
  });

  it("stashes the draft on setDraft and offers undo", () => {
    const { platform, host } = createTestPlatform(base());
    platform.local.setDraft("my text");
    host.emit({ type: "ui", action: { t: "setDraft", text: "from extension" } });
    expect(platform.store.getState().local.draft.text).toBe("from extension");
    const toast = platform.toasts.store.getState().toasts.at(-1);
    expect(toast?.action).toBeDefined();
    toast?.action?.run();
    expect(platform.store.getState().local.draft.text).toBe("my text");
    // Nothing typed is lost: the replacing text is kept in turn.
    expect(platform.store.getState().local.stashedDraft?.text).toBe("from extension");
  });

  it("keeps the undo toast until it is dismissed, and drops it once the stash is restored or discarded elsewhere", () => {
    const { platform, host } = createTestPlatform(base());
    platform.local.setDraft("my text");
    host.emit({ type: "ui", action: { t: "setDraft", text: "from extension" } });
    expect(platform.toasts.store.getState().toasts.at(-1)).toMatchObject({ level: "info", sticky: true });
    // An empty draft replaced later does not lose the earlier stash.
    platform.local.setDraft("");
    host.emit({ type: "ui", action: { t: "setDraft", text: "queued text" } });
    expect(platform.store.getState().local.stashedDraft?.text).toBe("my text");
    expect(platform.toasts.store.getState().toasts).toHaveLength(1);
    platform.local.discardStashedDraft();
    expect(platform.store.getState().local.stashedDraft).toBeNull();
    expect(platform.toasts.store.getState().toasts).toHaveLength(0);
  });

  it("keeps error toasts and toasts with an action until dismissed", () => {
    const { platform } = createTestPlatform(base());
    const run = () => {};
    platform.toasts.show({ level: "info", title: "a" });
    platform.toasts.show({ level: "info", title: "b", action: { label: "Show", run } });
    platform.toasts.show({ level: "error", title: "c", sticky: false });
    platform.toasts.show({ level: "warning", title: "d" });
    expect(platform.toasts.store.getState().toasts.map((toast) => toast.sticky)).toEqual([false, true, true, true]);
  });

  it("delivers other actions to subscribers and appends insertText to the draft when nobody listens", () => {
    const { platform, host } = createTestPlatform(base());
    const focus = vi.fn();
    platform.uiActions.on("focusInput", focus);
    host.emit({ type: "ui", action: { t: "focusInput" } });
    expect(focus).toHaveBeenCalledOnce();

    platform.local.setDraft("see");
    host.emit({ type: "ui", action: { t: "insertText", text: "@src/a.ts#L1-L5" } });
    expect(platform.store.getState().local.draft.text).toBe("see @src/a.ts#L1-L5");
  });

  it("a finished compaction toast offers to scroll to the divider", () => {
    const snapshot = readySnapshot("s1", {
      seq: 5,
      rows: [
        userRow("u1", "old"),
        { kind: "compaction", id: "c1", ts: 1, reason: "manual", summary: "s", running: false },
        userRow("u2", "kept"),
      ],
    });
    const { platform, host } = createTestPlatform(snapshot);
    const scrolled = vi.fn();
    platform.uiActions.on("scrollToRow", scrolled);
    host.emit({
      type: "ui",
      action: { t: "toast", toast: { level: "info", code: "compacted", params: { before: 12_550, after: 2_100 } } },
    });
    const toast = platform.toasts.store.getState().toasts.at(-1);
    expect(toast).toMatchObject({ level: "info" });
    expect(toast?.title).toContain("12.6K");
    toast?.action?.run();
    expect(scrolled).toHaveBeenCalledWith({ t: "scrollToRow", rowId: "c1" });
  });

  it("shows host toasts with localized text and raw detail", () => {
    const { platform, host } = createTestPlatform(base());
    host.emit({ type: "ui", action: { t: "toast", toast: { level: "info", code: "extNotify", text: "Deployed" } } });
    expect(platform.toasts.store.getState().toasts.at(-1)).toMatchObject({ level: "info", title: "Deployed" });
  });
});
