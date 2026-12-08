// @vitest-environment happy-dom
import { longTranscript, readySnapshot } from "@shared/protocol/fixtures";
import type { HostMsg } from "@shared/protocol/messages";
import type { ChatSnapshot, RowVM } from "@shared/protocol/viewmodel";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Rendered, renderWithStore, settle } from "../platform/testing";
import { MessageList } from "./MessageList";

// --- a tiny layout model: every row is 100 px tall, stacked; the viewport is 300 px -----------------

const ROW = 100;
const VIEWPORT = 300;
const scrollTops = new WeakMap<Element, number>();

function scrollerOf(el: Element): HTMLElement | null {
  return el.closest<HTMLElement>(".pia-transcript__scroller");
}

function rowIndex(el: Element): number {
  const scroller = scrollerOf(el);
  if (!scroller) return 0;
  return [...scroller.querySelectorAll("article[data-row-id]")].indexOf(el);
}

function contentHeight(scroller: Element): number {
  return scroller.querySelectorAll("article[data-row-id]").length * ROW;
}

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 400, width: 400, x: 0, y: top, toJSON() {} } as DOMRect;
}

const originals = {
  rect: HTMLElement.prototype.getBoundingClientRect,
  scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop"),
  scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
};

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly targets: Element[] = [];
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    FakeIntersectionObserver.instances = FakeIntersectionObserver.instances.filter((o) => o !== this);
  }
  trigger(isIntersecting: boolean) {
    this.callback(
      this.targets.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry),
      this as unknown as IntersectionObserver,
    );
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets: Element[] = [];
  constructor(readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    FakeResizeObserver.instances = FakeResizeObserver.instances.filter((o) => o !== this);
  }
  /** Reports a size change of `target` to the observers that watch it. */
  static resize(target: Element) {
    for (const observer of FakeResizeObserver.instances) {
      if (!observer.targets.includes(target)) continue;
      observer.callback([{ target } as ResizeObserverEntry], observer as unknown as ResizeObserver);
    }
  }
}

beforeEach(() => {
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const scroller = scrollerOf(this);
    if (this.classList.contains("pia-transcript__scroller")) return rect(0, VIEWPORT);
    const top = scroller ? -(scrollTops.get(scroller) ?? 0) : 0;
    if (this.tagName === "ARTICLE") return rect(top + rowIndex(this) * ROW, ROW);
    if (this.classList.contains("pia-turn")) {
      const rows = this.querySelectorAll(":scope > article");
      const first = rows[0];
      return first ? rect(top + rowIndex(first) * ROW, rows.length * ROW) : rect(top, 0);
    }
    return rect(0, 0);
  };
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      const max = Math.max(0, contentHeight(this) - VIEWPORT);
      const next = Math.min(max, Math.max(0, value));
      if (next === (scrollTops.get(this) ?? 0)) return;
      scrollTops.set(this, next);
      this.dispatchEvent(new Event("scroll"));
    },
  });
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      return this.classList.contains("pia-transcript__scroller") ? contentHeight(this) : 0;
    },
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) {
      return this.classList.contains("pia-transcript__scroller") ? VIEWPORT : 0;
    },
  });
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  FakeResizeObserver.instances = [];
});

let views: Rendered[] = [];
afterEach(() => {
  for (const view of views) view.unmount();
  views = [];
  HTMLElement.prototype.getBoundingClientRect = originals.rect;
  for (const key of ["scrollTop", "scrollHeight", "clientHeight"] as const) {
    const descriptor = originals[key];
    if (descriptor) Object.defineProperty(Element.prototype, key, descriptor);
  }
  vi.unstubAllGlobals();
});

function mount(snapshot: ChatSnapshot, options: Parameters<typeof renderWithStore>[2] = {}): Rendered {
  const view = renderWithStore(snapshot, <MessageList />, options);
  views.push(view);
  return view;
}

function scroller(view: Rendered): HTMLElement {
  const el = view.container.querySelector<HTMLElement>(".pia-transcript__scroller");
  if (!el) throw new Error("no scroller");
  return el;
}

/** The user scrolls (a wheel input, then the scroll position changes). */
function userScroll(view: Rendered, top: number) {
  const el = scroller(view);
  act(() => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: top < el.scrollTop ? -100 : 100, bubbles: true }));
    el.scrollTop = top;
  });
}

async function frames(n = 2) {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
  }
}

function jumpButton(view: Rendered): HTMLButtonElement | null {
  return (
    [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Jump to latest") ??
    null
  );
}

function deltas(view: Rendered, from: number, list: Extract<HostMsg, { type: "deltas" }>["deltas"]) {
  view.emit({
    type: "deltas",
    sessionKey: view.platform.store.getState().snapshot.sessionKey,
    from,
    to: from + 1,
    deltas: list,
  });
}

const rows20 = (): RowVM[] => longTranscript(10).map((row) => ({ ...row, ts: undefined }));

describe("follow the bottom", () => {
  it("starts at the bottom, releases on an upward scroll and jumps back", async () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    const el = scroller(view);
    expect(el.scrollTop).toBe(20 * ROW - VIEWPORT);
    expect(jumpButton(view)).toBeNull();

    userScroll(view, 500);
    expect(jumpButton(view)).not.toBeNull();
    await frames();
    expect(view.platform.store.getState().local.scrollAnchor).toEqual({ rowId: "a003", offset: 0 });

    act(() => jumpButton(view)?.click());
    expect(el.scrollTop).toBe(20 * ROW - VIEWPORT);
    expect(jumpButton(view)).toBeNull();
    await frames();
    expect(view.platform.store.getState().local.scrollAnchor).toBeNull();
  });

  it("stays at the bottom when the transcript gets shorter (the composer or the dock grows), unless released", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    const el = scroller(view);
    const bottom = 20 * ROW - VIEWPORT;
    // The viewport shrinks by 120 px: its scrollTop stays, so the end of the last row is now hidden.
    act(() => {
      scrollTops.set(el, bottom - 120);
      FakeResizeObserver.resize(el);
    });
    expect(el.scrollTop).toBe(bottom);
    userScroll(view, 500);
    act(() => FakeResizeObserver.resize(el));
    expect(el.scrollTop).toBe(500);
  });

  it("keeps following while rows stream in, and stays put when released", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    const el = scroller(view);
    deltas(view, 0, [{ t: "row.add", row: { kind: "notice", id: "n1", level: "info", code: "navigated" } }]);
    expect(el.scrollTop).toBe(21 * ROW - VIEWPORT);
    userScroll(view, 400);
    deltas(view, 1, [{ t: "row.add", row: { kind: "notice", id: "n2", level: "info", code: "navigated" } }]);
    expect(el.scrollTop).toBe(400);
  });

  it("re-engages when the user sends a message", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    const el = scroller(view);
    userScroll(view, 200);
    expect(jumpButton(view)).not.toBeNull();
    deltas(view, 0, [
      {
        t: "row.add",
        row: { kind: "user", id: "u-new", text: "next", sentText: "next", attachments: [], via: "prompt" },
      },
    ]);
    expect(el.scrollTop).toBe(21 * ROW - VIEWPORT);
    expect(jumpButton(view)).toBeNull();
  });

  it("handles the scrollToRow and scrollToBottom host actions", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    const row = view.container.querySelector<HTMLElement>('[data-row-id="u002"]');
    const spy = vi.fn();
    if (row) row.scrollIntoView = spy;
    view.emit({ type: "ui", action: { t: "scrollToRow", rowId: "u002" } });
    expect(spy).toHaveBeenCalledWith({ block: "start" });
    expect(document.activeElement).toBe(row);
    expect(jumpButton(view)).not.toBeNull();
    view.emit({ type: "ui", action: { t: "scrollToBottom" } });
    expect(scroller(view).scrollTop).toBe(20 * ROW - VIEWPORT);
  });

  it("scrollToRow brings a row out from under its turn's pinned prompt (a compaction divider)", () => {
    const rows = rows20();
    // A divider inside the turn of the 4th prompt, right after it.
    const at = rows.findIndex((row) => row.kind === "user" && row.id === "u003") + 1;
    rows.splice(at, 0, { kind: "compaction", id: "c1", reason: "manual", summary: "s", running: false });
    const view = mount(readySnapshot("t", { rows }));
    const el = scroller(view);
    const divider = view.container.querySelector<HTMLElement>('[data-row-id="c1"]');
    const prompt = view.container.querySelector<HTMLElement>('[data-row-id="u003"]');
    if (!divider || !prompt) throw new Error("rows missing");
    Object.defineProperty(prompt, "offsetHeight", { configurable: true, value: 60 });
    divider.scrollIntoView = () => {
      el.scrollTop = 700;
    };
    view.emit({ type: "ui", action: { t: "scrollToRow", rowId: "c1" } });
    expect(el.scrollTop).toBe(700 - 60 - 8);
    // A prompt itself is not moved.
    prompt.scrollIntoView = () => {
      el.scrollTop = 600;
    };
    view.emit({ type: "ui", action: { t: "scrollToRow", rowId: "u003" } });
    expect(el.scrollTop).toBe(600);
  });
});

describe("scroll anchor", () => {
  it("restores the persisted anchor on mount", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }), {
      persisted: { sessionKey: "t", scrollAnchor: { rowId: "u005", offset: 20 } },
    });
    // u005 is the 9th row (index 8).
    expect(scroller(view).scrollTop).toBe(8 * ROW + 20);
    expect(jumpButton(view)).not.toBeNull();
  });

  it("goes to the bottom when the anchored row is not loaded", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }), {
      persisted: { sessionKey: "t", scrollAnchor: { rowId: "gone", offset: 0 } },
    });
    expect(scroller(view).scrollTop).toBe(20 * ROW - VIEWPORT);
  });

  it("restores again when a fresh snapshot arrives (resync)", async () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    userScroll(view, 450);
    await frames();
    const anchor = view.platform.store.getState().local.scrollAnchor;
    expect(anchor).toEqual({ rowId: "u003", offset: 50 });
    act(() => {
      scrollTops.set(scroller(view), 0);
    });
    view.emit({ type: "snapshot", snapshot: { ...readySnapshot("t", { rows: rows20() }), seq: 5 } });
    expect(scroller(view).scrollTop).toBe(450);
  });

  it("keeps the first visible row in place when rows are prepended at scrollTop 0", async () => {
    const all = longTranscript(20);
    const view = mount(readySnapshot("t", { rows: all.slice(20), page: { hasMoreBefore: true, hiddenBefore: 20 } }));
    userScroll(view, 0);
    await frames();
    // The prompt at the very top may be the pinned one: the anchor is the answer below it.
    expect(view.platform.store.getState().local.scrollAnchor).toEqual({ rowId: "a011", offset: -100 });
    deltas(view, 0, [{ t: "rows.prepend", rows: all.slice(0, 20), page: { hasMoreBefore: false, hiddenBefore: 0 } }]);
    // u011 was at the top; it now has 20 rows above it and must still be at the top.
    expect(scroller(view).scrollTop).toBe(20 * ROW);
    const top = view.container.querySelector('[data-row-id="u011"]')?.getBoundingClientRect().top;
    expect(top).toBe(0);
  });
});

describe("paging", () => {
  it("asks for older rows when the sentinel nears the viewport, and from the button", async () => {
    const view = mount(readySnapshot("t", { rows: rows20(), page: { hasMoreBefore: true, hiddenBefore: 40 } }));
    expect(view.container.textContent).toContain("Load 40 earlier messages");
    const observer = FakeIntersectionObserver.instances.at(-1);
    expect(observer).toBeDefined();
    act(() => observer?.trigger(true));
    expect(view.host.intents().filter((i) => i.kind === "rows.loadBefore")).toHaveLength(1);
    // A second trigger while loading does not ask again.
    act(() => observer?.trigger(true));
    expect(view.host.intents().filter((i) => i.kind === "rows.loadBefore")).toHaveLength(1);
    await view.reply("rows.loadBefore", { loaded: 20 });
    await settle();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(view.platform.announcer.store.getState().polite).toContain("Loaded 20 earlier messages");
    // A new observer reports the sentinel's state again once loading has finished.
    act(() => FakeIntersectionObserver.instances.at(-1)?.trigger(true));
    expect(view.host.intents().filter((i) => i.kind === "rows.loadBefore")).toHaveLength(2);
  });

  it("uses a generous top margin so loading starts before the top is reached", () => {
    const spy = vi.fn((callback: IntersectionObserverCallback) => new FakeIntersectionObserver(callback));
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
          spy(callback);
          expect(options.rootMargin).toMatch(/^\d{4}px/);
          // biome-ignore lint/correctness/noConstructorReturn: test double
          return new FakeIntersectionObserver(callback);
        }
      },
    );
    mount(readySnapshot("t", { rows: rows20(), page: { hasMoreBefore: true, hiddenBefore: 1 } }));
    expect(spy).toHaveBeenCalled();
  });

  it("has no sentinel when everything is loaded", () => {
    const view = mount(readySnapshot("t", { rows: rows20() }));
    expect(FakeIntersectionObserver.instances).toHaveLength(0);
    expect(view.container.textContent).not.toContain("earlier messages");
  });
});

describe("feed semantics", () => {
  it("is a feed of articles with one tab stop that ↑/↓ move", () => {
    const view = mount(readySnapshot("t", { rows: rows20(), page: { hasMoreBefore: true, hiddenBefore: 7 } }));
    const feed = view.container.querySelector('[role="feed"]');
    expect(feed?.getAttribute("aria-label")).toBe("Messages");
    const articles = [...view.container.querySelectorAll<HTMLElement>("article")];
    expect(articles).toHaveLength(20);
    expect(articles.filter((a) => a.tabIndex === 0)).toHaveLength(1);
    expect(articles.at(-1)?.tabIndex).toBe(0);
    expect(articles[0]?.getAttribute("aria-posinset")).toBe("8");
    expect(articles[0]?.getAttribute("aria-label")).toBe("You");

    act(() => articles.at(-1)?.focus());
    act(() => {
      articles.at(-1)?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(articles.at(-2));
    const now = [...view.container.querySelectorAll<HTMLElement>("article")];
    expect(now.at(-2)?.tabIndex).toBe(0);
    expect(now.at(-1)?.tabIndex).toBe(-1);
  });

  it("marks the feed busy only while older messages load, not for a whole run", () => {
    const view = mount(
      readySnapshot("t", {
        rows: rows20(),
        run: { phase: "generating", since: 0, startedAt: 0 },
        page: { hasMoreBefore: true, hiddenBefore: 40 },
      }),
    );
    const feed = () => view.container.querySelector('[role="feed"]');
    expect(feed()?.getAttribute("aria-busy")).toBe("false");
    act(() => FakeIntersectionObserver.instances[0]?.trigger(true));
    expect(feed()?.getAttribute("aria-busy")).toBe("true");
  });

  it("shows an empty state without rows", () => {
    const view = mount(readySnapshot("t"));
    expect(view.container.textContent).toContain("Start a conversation");
  });
});
