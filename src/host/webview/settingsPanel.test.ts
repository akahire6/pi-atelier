import type { SettingsHostMsg, SettingsIntentName, SettingsSnapshot } from "@shared/protocol/settings";
import { beforeEach, describe, expect, it } from "vitest";
import type { SettingsResult } from "../services/settingsController";
import {
  isSettingsIntentName,
  parseSettingsWebMsg,
  type SettingsBackend,
  SettingsLink,
  type SettingsPort,
  toSettingsTab,
} from "./settingsPanel";
import { flush, memoryLogger } from "./testing";

type PatchMsg = Extract<SettingsHostMsg, { type: "patch" }>;

class FakeSettingsPort implements SettingsPort {
  readonly sent: SettingsHostMsg[] = [];
  visible: boolean;
  private readonly messages = new Set<(message: unknown) => void>();
  private readonly visibility = new Set<(visible: boolean) => void>();
  constructor(visible = true) {
    this.visible = visible;
  }
  postMessage(message: SettingsHostMsg): Promise<boolean> {
    this.sent.push(structuredClone(message));
    return Promise.resolve(true);
  }
  onDidReceiveMessage(listener: (message: unknown) => void) {
    this.messages.add(listener);
    return { dispose: () => this.messages.delete(listener) };
  }
  onDidChangeVisibility(listener: (visible: boolean) => void) {
    this.visibility.add(listener);
    return { dispose: () => this.visibility.delete(listener) };
  }
  receive(message: unknown): void {
    for (const listener of [...this.messages]) listener(message);
  }
  setVisible(visible: boolean): void {
    this.visible = visible;
    for (const listener of [...this.visibility]) listener(visible);
  }
  take(): SettingsHostMsg[] {
    return this.sent.splice(0);
  }
  types(): string[] {
    return this.sent.map((m) => m.type);
  }
  get listeners(): number {
    return this.messages.size + this.visibility.size;
  }
}

function snapshotAt(rev: number): SettingsSnapshot {
  return { schema: 1, rev } as SettingsSnapshot;
}

class FakeBackend implements SettingsBackend {
  rev = 0;
  readonly calls: { name: SettingsIntentName; payload: unknown }[] = [];
  result: SettingsResult<SettingsIntentName> = { ok: true, data: {} as never };
  private readonly listeners = new Set<(message: PatchMsg) => void>();
  /** When set, snapshot() waits for this promise (to emit patches meanwhile). */
  gate: Promise<void> | undefined;
  async snapshot(): Promise<SettingsSnapshot> {
    const rev = ++this.rev;
    if (this.gate) await this.gate;
    return snapshotAt(rev);
  }
  async handle(name: SettingsIntentName, payload: unknown) {
    this.calls.push({ name, payload });
    return this.result;
  }
  onDidChange(listener: (message: PatchMsg) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  patch(): PatchMsg {
    const message: PatchMsg = { type: "patch", rev: ++this.rev, patch: { proposals: [] } };
    for (const listener of [...this.listeners]) listener(message);
    return message;
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

const READY = { type: "ready", schema: 1 };

let port: FakeSettingsPort;
let backend: FakeBackend;
let logger: ReturnType<typeof memoryLogger>;

function makeLink(options: { initialTab?: "mcp" | "web" } = {}): SettingsLink {
  return new SettingsLink({ port, backend, logger, ...options });
}

beforeEach(() => {
  port = new FakeSettingsPort(true);
  backend = new FakeBackend();
  logger = memoryLogger();
});

describe("startup", () => {
  it("sends nothing before ready, then a snapshot, then the requested tab", async () => {
    makeLink({ initialTab: "mcp" });
    backend.patch();
    expect(port.sent).toEqual([]);
    port.receive(READY);
    await flush();
    expect(port.take()).toEqual([snapshotWithRev(2), { type: "reveal", tab: "mcp" }]);
  });

  it("answers every ready (a webview that saw a revision gap) with a fresh snapshot", async () => {
    makeLink();
    port.receive(READY);
    await flush();
    port.receive(READY);
    await flush();
    expect(port.types()).toEqual(["snapshot", "snapshot"]);
  });

  it("reveals at once when ready", async () => {
    const link = makeLink();
    port.receive(READY);
    await flush();
    port.take();
    link.reveal("web");
    expect(port.take()).toEqual([{ type: "reveal", tab: "web" }]);
  });
});

function snapshotWithRev(rev: number): SettingsHostMsg {
  return { type: "snapshot", snapshot: snapshotAt(rev) };
}

describe("patches", () => {
  it("forwards patches in order after the snapshot", async () => {
    makeLink();
    port.receive(READY);
    await flush();
    port.take();
    const a = backend.patch();
    const b = backend.patch();
    expect(port.take()).toEqual([a, b]);
  });

  it("sends patches produced while the snapshot is built only when they are newer", async () => {
    makeLink();
    let open: () => void = () => {};
    backend.gate = new Promise((resolve) => {
      open = resolve;
    });
    port.receive(READY);
    await flush();
    // rev 1 is the snapshot being built; rev 2 arrives meanwhile.
    const later = backend.patch();
    open();
    await flush();
    expect(port.take()).toEqual([snapshotWithRev(1), later]);
  });

  it("drops patches while hidden and sends a fresh snapshot when shown", async () => {
    makeLink();
    port.receive(READY);
    await flush();
    port.take();
    port.setVisible(false);
    backend.patch();
    expect(port.sent).toEqual([]);
    port.setVisible(true);
    await flush();
    expect(port.types()).toEqual(["snapshot"]);
  });

  it("waits for visibility before the first snapshot", async () => {
    port = new FakeSettingsPort(false);
    makeLink();
    port.receive(READY);
    await flush();
    expect(port.sent).toEqual([]);
    port.setVisible(true);
    await flush();
    expect(port.types()).toEqual(["snapshot"]);
  });
});

describe("intents", () => {
  it("replies with the same reqId and name", async () => {
    makeLink();
    port.receive({ type: "intent", reqId: "r1", name: "models.detect", payload: {} });
    await flush();
    expect(backend.calls).toEqual([{ name: "models.detect", payload: {} }]);
    expect(port.take()).toEqual([{ type: "reply", reqId: "r1", name: "models.detect", ok: true, data: {} }]);
  });

  it("forwards failures as error codes", async () => {
    makeLink();
    backend.result = { ok: false, error: { code: "busy" } };
    port.receive({ type: "intent", reqId: "r2", name: "proposal.apply", payload: { proposalId: "p1" } });
    await flush();
    expect(port.take()).toEqual([
      { type: "reply", reqId: "r2", name: "proposal.apply", ok: false, error: { code: "busy" } },
    ]);
  });

  it("answers an invalid intent that has a reqId, and ignores other junk", async () => {
    makeLink();
    port.receive({ type: "intent", reqId: "r3", name: "fs.writeFile", payload: {} });
    port.receive({ type: "intent", name: "models.detect" });
    port.receive("hello");
    await flush();
    expect(backend.calls).toEqual([]);
    expect(port.take()).toEqual([
      {
        type: "reply",
        reqId: "r3",
        name: "tab.select",
        ok: false,
        error: { code: "invalid-input", message: "unknown intent" },
      },
    ]);
    expect(logger.lines.filter((line) => line.level === "warn")).toHaveLength(3);
  });

  it("unsubscribes on dispose", async () => {
    const link = makeLink();
    expect(port.listeners).toBe(2);
    expect(backend.listenerCount).toBe(1);
    link.dispose();
    expect(port.listeners).toBe(0);
    expect(backend.listenerCount).toBe(0);
    port.receive(READY);
    await flush();
    expect(port.sent).toEqual([]);
  });
});

describe("parsing", () => {
  it("validates messages from the webview", () => {
    expect(parseSettingsWebMsg({ type: "ready", schema: 1 })).toEqual({ kind: "ready", schema: 1 });
    expect(
      parseSettingsWebMsg({ type: "intent", reqId: "a", name: "web.test", payload: { provider: "brave" } }),
    ).toEqual({
      kind: "intent",
      reqId: "a",
      name: "web.test",
      payload: { provider: "brave" },
    });
    expect(parseSettingsWebMsg({ type: "intent", reqId: "a", name: "web.test", payload: [] })).toMatchObject({
      kind: "invalid",
      reqId: "a",
    });
    expect(parseSettingsWebMsg({ type: "intent", reqId: "x".repeat(200), name: "web.test" })).toMatchObject({
      kind: "invalid",
    });
    expect(parseSettingsWebMsg(null)).toMatchObject({ kind: "invalid" });
    expect(isSettingsIntentName("toString")).toBe(false);
    expect(isSettingsIntentName("settings.openVsCode")).toBe(true);
  });

  it("maps the chat's tab names", () => {
    expect(toSettingsTab("webSearch")).toBe("web");
    expect(toSettingsTab("models")).toBe("models");
    expect(toSettingsTab("nope")).toBeUndefined();
    expect(toSettingsTab(undefined)).toBeUndefined();
  });
});
