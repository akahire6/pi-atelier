import type { UiDelta } from "@shared/protocol/delta";
import { DEFAULT_UI_CONFIG, type HostMsg } from "@shared/protocol/messages";
import { UI_SCHEMA } from "@shared/protocol/viewmodel";
import { beforeEach, describe, expect, it } from "vitest";
import type { IntentResult } from "../ports";
import { prefLocalIntent, type UiState, WebviewLink, type WebviewLinkOptions } from "./link";
import { FakePort, FakeSession, flush, memoryLogger } from "./testing";

const READY = { type: "ready", schema: UI_SCHEMA };
const delta = (text: string): UiDelta => ({ t: "block.text", rowId: "r1", index: 0, append: text });

let port: FakePort;
let session: FakeSession;
let logger: ReturnType<typeof memoryLogger>;
let ui: UiState;

function makeLink(options: Partial<WebviewLinkOptions> = {}): WebviewLink {
  return new WebviewLink({ port, logger, readUi: () => ui, rendered: ui, ...options });
}

beforeEach(() => {
  port = new FakePort(true);
  session = new FakeSession({ cwd: "/work" }, "chat-1");
  logger = memoryLogger();
  ui = { config: DEFAULT_UI_CONFIG, theme: "dark" };
});

describe("startup", () => {
  it("sends nothing before ready, then answers ready with a snapshot", () => {
    const link = makeLink();
    link.bind(session);
    session.emit({ from: 0, to: 1, deltas: [delta("a")] });
    expect(port.sent).toEqual([]);

    port.receive(READY);
    expect(port.sent).toEqual([{ type: "snapshot", snapshot: session.snapshot() }]);
    expect(session.visible).toBe(true);
  });

  it("forwards batches after the snapshot, in order, tagged with the session key", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    session.emit({ from: 0, to: 1, deltas: [delta("a")] });
    session.emit({ from: 1, to: 3, deltas: [delta("b"), delta("c")] });
    expect(port.take()).toEqual([
      { type: "deltas", sessionKey: "chat-1", from: 0, to: 1, deltas: [delta("a")] },
      { type: "deltas", sessionKey: "chat-1", from: 1, to: 3, deltas: [delta("b"), delta("c")] },
    ]);
  });

  it("answers every ready (a reloaded webview) with a fresh snapshot", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    session.emit({ from: 0, to: 4, deltas: [] });
    port.take();
    port.receive({ ...READY, sessionKey: "chat-1", seq: 4 });
    expect(port.take()).toEqual([{ type: "snapshot", snapshot: session.snapshot() }]);
  });

  it("asks for a session when ready arrives unbound, and binds it with one snapshot", () => {
    const hints: unknown[] = [];
    const link = makeLink({
      onUnboundReady: (hint) => {
        hints.push(hint);
        link.bind(session);
      },
    });
    port.receive({ ...READY, sessionKey: "old-key" });
    expect(hints).toEqual([{ sessionKey: "old-key" }]);
    expect(port.types()).toEqual(["snapshot"]);
  });

  it("sends the title on bind and on change", () => {
    const titles: string[] = [];
    const link = makeLink({ onTitle: (title) => titles.push(title) });
    link.bind(session);
    session.rename("auth refactor");
    expect(titles).toEqual(["New chat", "auth refactor"]);
  });
});

describe("visibility", () => {
  it("sends nothing while hidden and a snapshot when shown again", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();

    port.setVisible(false);
    expect(session.visible).toBe(false);
    session.emit({ from: 0, to: 1, deltas: [delta("a")] });
    session.action({ t: "toast", toast: { level: "info", code: "copied" } });
    expect(port.sent).toEqual([]);

    port.setVisible(true);
    expect(session.visible).toBe(true);
    expect(port.take()).toEqual([
      { type: "snapshot", snapshot: session.snapshot() },
      { type: "ui", action: { t: "toast", toast: { level: "info", code: "copied" } } },
    ]);
    session.emit({ from: 1, to: 2, deltas: [delta("b")] });
    expect(port.types()).toEqual(["deltas"]);
  });

  it("sends one snapshot when the session invalidates while becoming visible", () => {
    session.invalidateOnShow = true;
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.setVisible(false);
    port.setVisible(true);
    expect(port.types()).toEqual(["snapshot"]);
  });

  it("starts hidden: the session is told, and ready waits for visibility before the snapshot", () => {
    port = new FakePort(false);
    const link = makeLink();
    link.bind(session);
    expect(session.visible).toBe(false);
    port.receive(READY);
    expect(port.sent).toEqual([]);
    port.setVisible(true);
    expect(port.types()).toEqual(["snapshot"]);
  });

  it("sends a snapshot when the session invalidates it", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    session.invalidate();
    expect(port.types()).toEqual(["snapshot"]);
  });
});

describe("resync", () => {
  it("answers resync with a snapshot", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "resync", reason: "gap", detail: "seq 3, batch 5..6" });
    expect(port.types()).toEqual(["snapshot"]);
  });
});

describe("validation", () => {
  it("rejects invalid messages and answers with an invalid reply when they carry a reqId", async () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive("not an object");
    port.receive({ type: "intent", reqId: "q1", intent: { kind: "rm -rf" } });
    port.receive({ type: "intent", reqId: "q2", intent: { kind: "open.file", path: "" } });
    port.receive({ type: "ready", schema: 999 });
    port.receive({ type: "snapshot", snapshot: {} });
    await flush();
    expect(session.intents).toEqual([]);
    expect(port.take()).toEqual([
      { type: "reply", reqId: "q1", ok: false, error: { code: "invalid", message: "unknown intent kind: rm -rf" } },
      { type: "reply", reqId: "q2", ok: false, error: { code: "invalid", message: "open.file: invalid field path" } },
    ]);
    expect(logger.lines.filter((line) => line.level === "warn")).toHaveLength(5);
  });

  it("passes only the validated fields of an intent to the session", async () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.receive({ type: "intent", intent: { kind: "copy", text: "hi", extra: "dropped" } });
    await flush();
    expect(session.intents).toEqual([{ kind: "copy", text: "hi" }]);
  });
});

describe("intents", () => {
  it("correlates replies with their reqId, whatever order the results arrive in", async () => {
    const resolvers = new Map<string, (result: IntentResult) => void>();
    session.handler = (intent) =>
      new Promise((resolve) => {
        resolvers.set(intent.kind, resolve);
      });
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "intent", reqId: "a", intent: { kind: "model.list" } });
    port.receive({ type: "intent", reqId: "b", intent: { kind: "rows.loadBefore" } });
    port.receive({ type: "intent", intent: { kind: "abort" } });
    await flush();
    resolvers.get("rows.loadBefore")?.({ ok: true, data: { loaded: 3 } });
    resolvers.get("model.list")?.({ ok: false, error: { code: "notReady", message: "no process" } });
    resolvers.get("abort")?.({ ok: true, data: null });
    await flush();
    expect(port.take()).toEqual([
      { type: "reply", reqId: "b", ok: true, data: { loaded: 3 } },
      { type: "reply", reqId: "a", ok: false, error: { code: "notReady", message: "no process" } },
    ]);
  });

  it("acknowledges intents without data with null", async () => {
    session.handler = async () => ({ ok: true, data: null });
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "intent", reqId: "x", intent: { kind: "abort" } });
    await flush();
    expect(port.take()).toEqual([{ type: "reply", reqId: "x", ok: true, data: null }]);
  });

  it("turns a throwing session into a failed reply", async () => {
    session.handler = async () => {
      throw new Error("boom");
    };
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "intent", reqId: "x", intent: { kind: "abort" } });
    await flush();
    expect(port.take()).toEqual([{ type: "reply", reqId: "x", ok: false, error: { code: "failed", message: "boom" } }]);
  });

  it("replies notReady while no session is bound", async () => {
    makeLink();
    port.receive(READY);
    port.receive({ type: "intent", reqId: "x", intent: { kind: "abort" } });
    await flush();
    expect(port.take()).toEqual([
      {
        type: "reply",
        reqId: "x",
        ok: false,
        error: { code: "notReady", message: "no chat session is bound to this webview" },
      },
    ]);
  });

  it("lets the VS Code layer answer some intents itself", async () => {
    const link = makeLink({
      localIntent: (intent) => (intent.kind === "pref.set" ? Promise.resolve({ ok: true, data: null }) : undefined),
    });
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "intent", reqId: "p", intent: { kind: "pref.set", key: "density", value: "focus" } });
    port.receive({ type: "intent", reqId: "c", intent: { kind: "copy", text: "x" } });
    await flush();
    expect(session.intents).toEqual([{ kind: "copy", text: "x" }]);
    expect(port.take()).toEqual([
      { type: "reply", reqId: "p", ok: true, data: null },
      { type: "reply", reqId: "c", ok: true, data: null },
    ]);
  });

  it("answers pref.set exactly once, in the VS Code layer, and never forwards it to the session", async () => {
    const writes: [string, string][] = [];
    const link = makeLink({
      localIntent: prefLocalIntent(async (key, value) => {
        writes.push([key, value]);
        return value !== "huge";
      }),
    });
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "intent", reqId: "a", intent: { kind: "pref.set", key: "density", value: "focus" } });
    port.receive({ type: "intent", reqId: "b", intent: { kind: "pref.set", key: "density", value: "huge" } });
    port.receive({ type: "intent", reqId: "c", intent: { kind: "abort" } });
    await flush();
    expect(writes).toEqual([
      ["density", "focus"],
      ["density", "huge"],
    ]);
    expect(session.intents).toEqual([{ kind: "abort" }]);
    const replies = port.take();
    expect(replies).toHaveLength(3);
    expect(replies).toEqual(
      expect.arrayContaining([
        { type: "reply", reqId: "a", ok: true, data: null },
        { type: "reply", reqId: "b", ok: false, error: { code: "invalid", message: "unsupported value for density" } },
        { type: "reply", reqId: "c", ok: true, data: null },
      ]),
    );
  });

  it("holds a reply produced while hidden until the webview is shown again", async () => {
    let finish: (result: IntentResult) => void = () => {};
    session.handler = () => new Promise((resolve) => (finish = resolve));
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.receive({ type: "intent", reqId: "x", intent: { kind: "compact" } });
    port.setVisible(false);
    finish({ ok: true, data: null });
    await flush();
    expect(port.sent).toEqual([]);
    port.setVisible(true);
    expect(port.take()).toEqual([
      { type: "snapshot", snapshot: session.snapshot() },
      { type: "reply", reqId: "x", ok: true, data: null },
    ]);
  });
});

describe("ui actions, config, theme and logs", () => {
  it("queues UI actions until the webview is ready", () => {
    const link = makeLink();
    link.bind(session);
    link.ui({ t: "focusInput" });
    expect(port.sent).toEqual([]);
    port.receive(READY);
    expect(port.take()).toEqual([
      { type: "snapshot", snapshot: session.snapshot() },
      { type: "ui", action: { t: "focusInput" } },
    ]);
  });

  it("forwards the session's UI actions", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    session.action({ t: "setDraft", text: "hello" });
    expect(port.take()).toEqual([{ type: "ui", action: { t: "setDraft", text: "hello" } }]);
  });

  it("sends only the changed settings, and the theme when it changed", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    ui = { config: { ...DEFAULT_UI_CONFIG, density: "verbose" }, theme: "dark" };
    link.refreshUi();
    ui = { config: { ...ui.config }, theme: "hcLight" };
    link.refreshUi();
    link.refreshUi();
    expect(port.take()).toEqual([
      { type: "config", config: { density: "verbose" } },
      { type: "config", config: {}, theme: "hcLight" },
    ]);
  });

  it("catches up with settings changed while hidden, and with settings newer than the HTML on ready", () => {
    const link = makeLink();
    link.bind(session);
    ui = { config: { ...DEFAULT_UI_CONFIG, showPerf: false }, theme: "light" };
    link.refreshUi();
    expect(port.sent).toEqual([]);
    port.receive(READY);
    expect(port.take()).toEqual([
      { type: "config", config: { showPerf: false }, theme: "light" },
      { type: "snapshot", snapshot: session.snapshot() },
    ]);
    port.setVisible(false);
    ui = { config: { ...ui.config, sendKey: "modEnter" }, theme: "light" };
    link.refreshUi();
    expect(port.sent).toEqual([]);
    port.setVisible(true);
    expect(port.types()).toEqual(["config", "snapshot"]);
    expect((port.sent[0] as Extract<HostMsg, { type: "config" }>).config).toEqual({ sendKey: "modEnter" });
  });

  it("writes webview log messages to the logger", () => {
    makeLink({ name: "sidebar" });
    port.receive({ type: "log", level: "error", message: "render failed" });
    expect(logger.lines).toContainEqual({ level: "error", message: "[sidebar] [webview] render failed" });
  });
});

describe("rebinding and disposal", () => {
  it("switches to another session: snapshot of the new one, batches of the old one ignored", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    const other = new FakeSession({ cwd: "/work" }, "chat-2");
    link.bind(other);
    expect(port.take()).toEqual([{ type: "snapshot", snapshot: other.snapshot() }]);
    session.emit({ from: 0, to: 1, deltas: [delta("old")] });
    other.emit({ from: 0, to: 1, deltas: [delta("new")] });
    expect(port.take()).toEqual([{ type: "deltas", sessionKey: "chat-2", from: 0, to: 1, deltas: [delta("new")] }]);
    expect(session.listenerCount).toBe(0);
  });

  it("dispose unsubscribes everything and hides the session", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    link.dispose();
    expect(session.listenerCount).toBe(0);
    expect(port.listenerCount).toBe(0);
    expect(session.visible).toBe(false);
    session.emit({ from: 0, to: 1, deltas: [] });
    link.ui({ t: "focusInput" });
    expect(port.sent).toEqual([]);
  });

  it("a re-render resets readiness and drops what was queued for the old page", () => {
    const link = makeLink();
    link.bind(session);
    port.receive(READY);
    port.take();
    port.setVisible(false);
    link.ui({ t: "focusInput" });
    link.rendered(ui);
    port.setVisible(true);
    expect(port.sent).toEqual([]);
    port.receive(READY);
    expect(port.types()).toEqual(["snapshot"]);
  });

  it("caps the queue", () => {
    const link = makeLink({ maxQueued: 2 });
    link.bind(session);
    link.ui({ t: "focusInput" });
    link.ui({ t: "blurInput" });
    link.ui({ t: "scrollToBottom" });
    port.receive(READY);
    expect(port.take().slice(1)).toEqual([
      { type: "ui", action: { t: "blurInput" } },
      { type: "ui", action: { t: "scrollToBottom" } },
    ]);
  });
});
