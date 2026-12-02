import { readySnapshot } from "@shared/protocol/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultInitPayload } from "./init";
import { MemoryHost } from "./memoryHost";
import { capExpanded, createPersister, emptyPersisted, MAX_EXPANDED, sanitizePersisted } from "./persist";
import { createPlatform } from "./platform";

describe("sanitizePersisted", () => {
  it("returns an empty state for nothing, garbage or another version", () => {
    expect(sanitizePersisted(undefined)).toEqual(emptyPersisted());
    expect(sanitizePersisted("x")).toEqual(emptyPersisted());
    expect(sanitizePersisted({ v: 2, draft: { text: "a" } })).toEqual(emptyPersisted());
  });

  it("keeps valid fields and repairs bad ones", () => {
    const state = sanitizePersisted({
      v: 1,
      sessionKey: "s1",
      draft: { text: "hello", selectionStart: 99, selectionEnd: -3 },
      scrollAnchor: { rowId: "u1", offset: "x" },
      expanded: { t1: true, t2: "yes", t3: false },
    });
    expect(state).toEqual({
      v: 1,
      sessionKey: "s1",
      draft: { text: "hello", selectionStart: 5, selectionEnd: 5 },
      scrollAnchor: { rowId: "u1", offset: 0 },
      expanded: { t1: true, t3: false },
    });
  });

  it("caps expansion overrides, keeping the newest", () => {
    const many: Record<string, boolean> = {};
    for (let i = 0; i < MAX_EXPANDED + 5; i++) many[`k${i}`] = true;
    const capped = capExpanded(many);
    expect(Object.keys(capped)).toHaveLength(MAX_EXPANDED);
    expect(capped.k0).toBeUndefined();
    expect(capped[`k${MAX_EXPANDED + 4}`]).toBe(true);
  });
});

describe("createPersister", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("writes the state read at write time, once per delay, and flushes on demand", () => {
    const setState = vi.fn();
    let current = { ...emptyPersisted(), draft: { text: "a", selectionStart: 1, selectionEnd: 1 } };
    const persister = createPersister({ setState }, () => current, { delayMs: 250 });
    persister.schedule();
    current = { ...emptyPersisted(), draft: { text: "ab", selectionStart: 2, selectionEnd: 2 } };
    persister.schedule();
    expect(setState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(setState).toHaveBeenCalledTimes(1);
    expect(setState).toHaveBeenLastCalledWith(current);

    persister.schedule();
    persister.flush();
    expect(setState).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1000);
    expect(setState).toHaveBeenCalledTimes(2);

    // dispose writes a pending change, then stops.
    persister.schedule();
    persister.dispose();
    expect(setState).toHaveBeenCalledTimes(3);
    persister.flush();
    expect(setState).toHaveBeenCalledTimes(3);
  });
});

describe("platform persistence", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("restores local state from getState and saves changes debounced", () => {
    const host = new MemoryHost();
    host.setState({
      v: 1,
      sessionKey: "s1",
      draft: { text: "draft", selectionStart: 2, selectionEnd: 2 },
      scrollAnchor: { rowId: "u3", offset: 40 },
      expanded: { t1: false },
    });
    const platform = createPlatform({ host, init: defaultInitPayload(), observeTheme: false, doc: null });
    const local = platform.store.getState().local;
    expect(local.draft).toEqual({ text: "draft", selectionStart: 2, selectionEnd: 2 });
    expect(local.scrollAnchor).toEqual({ rowId: "u3", offset: 40 });
    expect(local.expanded).toEqual({ t1: false });

    const setState = vi.spyOn(host, "setState");
    platform.local.setDraft("draft!");
    platform.local.setExpanded("t2", true);
    expect(setState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(setState).toHaveBeenCalledTimes(1);
    expect(setState.mock.calls[0]?.[0]).toMatchObject({
      v: 1,
      sessionKey: "s1",
      draft: { text: "draft!", selectionStart: 6, selectionEnd: 6 },
      expanded: { t1: false, t2: true },
    });

    // Non-persisted fields do not cause writes.
    platform.local.setDockSelection("ap1");
    vi.advanceTimersByTime(1000);
    expect(setState).toHaveBeenCalledTimes(1);
    platform.dispose();
  });

  it("writes sessionKey and seq at the top level as soon as the first snapshot arrives (host contract)", () => {
    const host = new MemoryHost();
    const platform = createPlatform({ host, init: defaultInitPayload(), observeTheme: false, doc: null });
    platform.start();
    expect(host.posted[0]).toEqual({ type: "ready", schema: 1 });
    host.emit({ type: "snapshot", snapshot: { ...readySnapshot("s1"), seq: 7 } });
    // No timer needed: the tab serializer must find the key even if the window reloads right away.
    expect(host.getState()).toMatchObject({ v: 1, sessionKey: "s1", seq: 7 });
    platform.dispose();
  });

  it("reports the restored sessionKey and seq in ready after a reload", () => {
    const host = new MemoryHost();
    host.setState({ v: 1, sessionKey: "s1", seq: 42, draft: { text: "" }, scrollAnchor: null, expanded: {} });
    const platform = createPlatform({ host, init: defaultInitPayload(), observeTheme: false, doc: null });
    platform.start();
    expect(host.posted[0]).toEqual({ type: "ready", schema: 1, sessionKey: "s1", seq: 42 });
    platform.dispose();
  });

  it("saves the cleared expansion state when the session changes", () => {
    const host = new MemoryHost();
    host.setState({ v: 1, sessionKey: "old", draft: { text: "" }, scrollAnchor: null, expanded: { t1: true } });
    const platform = createPlatform({ host, init: defaultInitPayload(), observeTheme: false, doc: null });
    platform.start();
    host.emit({ type: "snapshot", snapshot: readySnapshot("new") });
    expect(host.getState()).toMatchObject({ sessionKey: "new", expanded: {} });
    platform.dispose();
  });

  it("setExpanded(null) forgets an override and identical values do not write", () => {
    const host = new MemoryHost();
    const platform = createPlatform({ host, init: defaultInitPayload(), observeTheme: false, doc: null });
    const setState = vi.spyOn(host, "setState");
    platform.local.setExpanded("t1", true);
    platform.local.setExpanded("t1", true);
    vi.advanceTimersByTime(250);
    expect(setState).toHaveBeenCalledTimes(1);
    platform.local.setExpanded("t1", null);
    vi.advanceTimersByTime(250);
    expect(platform.store.getState().local.expanded).toEqual({});
    expect(setState).toHaveBeenCalledTimes(2);
    platform.dispose();
  });
});
