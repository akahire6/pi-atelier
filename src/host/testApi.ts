// Test-only hooks for the VS Code integration tests (test/integration). `activate` returns this object only when
// the environment variable PIA_TEST_API is "1" (set by .vscode-test.mjs); otherwise it returns undefined and
// nothing here runs.
//
// Everything is read-only from the tests' point of view, with two observation shims that are installed only in
// test mode: the logger's methods are wrapped to keep the lines in memory, and each webview link's port is
// wrapped to count the messages that go in and out. Both reach private fields of ChatHub / WebviewLink through
// narrow casts; when those internals change, `instrumented` turns false and the tests say so.

import type { ChatSession, Logger } from "./ports";
import type { ChatHub } from "./webview/chatHub";
import type { WebviewLink, WebviewPort } from "./webview/link";
import type { ChatRecord, ChatRegistry } from "./webview/registry";

export const TEST_API_ENV = "PIA_TEST_API";

type Level = "debug" | "info" | "warn" | "error";
const LEVELS: readonly Level[] = ["debug", "info", "warn", "error"];
const MAX_LINES = 5_000;
const MAX_WEBVIEW_LOGS = 200;

export interface TestLogLine {
  level: Level;
  message: string;
  /** Milliseconds since the epoch. */
  at: number;
}

export interface TestSurfaceInfo {
  slot: string;
  kind: "sidebar" | "panel";
  /** Sidebar surfaces: the view id (`piAtelier.chat` or `piAtelier.chatPrimary`). */
  viewId?: string;
  visible: boolean;
  active: boolean;
  /** The loaded page has posted `ready`. */
  ready: boolean;
  disposed: boolean;
  sessionKey?: string;
  /** Messages received from the webview, by `type`. */
  received: Record<string, number>;
  /** Messages posted to the webview, by `type`. */
  posted: Record<string, number>;
  /** `log` messages from the webview: `<level> <message>`. */
  webviewLogs: string[];
  /** False when the counters could not be attached (ChatHub / WebviewLink internals changed). */
  instrumented: boolean;
}

export interface PiAtelierTestApi {
  readonly version: 1;
  /** Every line written to the extension's log since activation started. */
  logs(): TestLogLine[];
  /** Context keys as the chat hub last set them. */
  contextKeys(): Record<string, unknown>;
  /** The value of `piAtelier.chatInPrimary` the hub resolves for this VS Code version and settings. */
  chatInPrimary(): boolean;
  /** Every view and tab the hub knows, bound or not. */
  surfaces(): TestSurfaceInfo[];
  /** The slot commands act on (active tab, else visible sidebar, else last used). */
  targetSlot(): string | undefined;
  slots(): string[];
  session(slot: string): ChatSession | undefined;
  sessions(): ChatSession[];
  record(key: string): ChatRecord | undefined;
}

export interface TestApiBuilder {
  /** Called once the chat hub and registry exist. */
  attach(deps: { hub: ChatHub; registry: ChatRegistry }): PiAtelierTestApi;
}

interface Counters {
  received: Record<string, number>;
  posted: Record<string, number>;
  webviewLogs: string[];
  instrumented: boolean;
}

interface HubInternals {
  sidebars?: unknown;
  panels?: unknown;
  contextValues?: unknown;
}

type SurfaceLike = {
  slot: string;
  kind: "sidebar" | "panel";
  viewId?: unknown;
  visible: boolean;
  active: boolean;
  link: WebviewLink;
};

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function typeOf(message: unknown): string {
  if (message !== null && typeof message === "object" && typeof (message as { type?: unknown }).type === "string") {
    return (message as { type: string }).type;
  }
  return "?";
}

function mapValues(value: unknown): SurfaceLike[] {
  return value instanceof Map ? ([...value.values()] as SurfaceLike[]) : [];
}

/** `false` in the published build (esbuild `define` with `--production`); undefined in tests and dev builds. */
declare const PIA_TEST_HOOKS: boolean | undefined;

/**
 * Returns a builder when PIA_TEST_API is "1", otherwise undefined. Call it right after the logger is created. The
 * published build has no test API at all: the check below is constant there and the rest is removed (security
 * audit 2026-12-03, C-7).
 */
export function createTestApi(logger: Logger): TestApiBuilder | undefined {
  if (!(typeof PIA_TEST_HOOKS === "undefined" || PIA_TEST_HOOKS)) return undefined;
  if (process.env[TEST_API_ENV] !== "1") return undefined;

  const lines: TestLogLine[] = [];
  for (const level of LEVELS) {
    const original = logger[level].bind(logger);
    logger[level] = (message: string, ...data: unknown[]) => {
      lines.push({ level, message, at: Date.now() });
      if (lines.length > MAX_LINES) lines.shift();
      original(message, ...data);
    };
  }

  return {
    attach({ hub, registry }) {
      const internals = hub as unknown as HubInternals;
      const counters = new WeakMap<WebviewLink, Counters>();
      const contexts = new Map<string, unknown>();

      const instrument = (link: WebviewLink): Counters => {
        const existing = counters.get(link);
        if (existing) return existing;
        const entry: Counters = { received: {}, posted: {}, webviewLogs: [], instrumented: false };
        counters.set(link, entry);
        const port = (link as unknown as { options?: { port?: WebviewPort } }).options?.port;
        if (!port || typeof port.postMessage !== "function") return entry;
        const post = port.postMessage.bind(port);
        port.postMessage = (message) => {
          bump(entry.posted, message.type);
          return post(message);
        };
        port.onDidReceiveMessage((message) => {
          const type = typeOf(message);
          bump(entry.received, type);
          if (type === "log") {
            const { level, message: text } = message as { level?: unknown; message?: unknown };
            entry.webviewLogs.push(`${String(level)} ${String(text)}`);
            if (entry.webviewLogs.length > MAX_WEBVIEW_LOGS) entry.webviewLogs.shift();
          }
        });
        entry.instrumented = true;
        return entry;
      };

      const allSurfaces = (): SurfaceLike[] => {
        const known = [...mapValues(internals.panels), ...mapValues(internals.sidebars)];
        if (known.length > 0) return known;
        // Internals changed: fall back to the public view (bound surfaces only).
        return hub.surfaces() as SurfaceLike[];
      };
      const instrumentAll = () => {
        for (const surface of allSurfaces()) instrument(surface.link);
      };

      // Every new view or tab ends in `updateContext()` before its page can post `ready`, and a new chat emits a
      // registry change before it is bound: both are early enough to count every message.
      const updateContext = hub.updateContext.bind(hub);
      hub.updateContext = () => {
        instrumentAll();
        updateContext();
      };
      const setContext = hub.setContext.bind(hub);
      hub.setContext = (key, value) => {
        contexts.set(key, value);
        setContext(key, value);
      };
      registry.onDidChange(instrumentAll);
      instrumentAll();

      return {
        version: 1,
        logs: () => lines.slice(),
        contextKeys: () => {
          const values = internals.contextValues instanceof Map ? internals.contextValues : contexts;
          return Object.fromEntries(values as Map<string, unknown>);
        },
        chatInPrimary: () => hub.chatInPrimary,
        surfaces: () => {
          instrumentAll();
          return allSurfaces().map((surface): TestSurfaceInfo => {
            const entry = instrument(surface.link);
            const key = surface.link.session?.key;
            return {
              slot: surface.slot,
              kind: surface.kind,
              ...(typeof surface.viewId === "string" ? { viewId: surface.viewId } : {}),
              visible: surface.visible,
              active: surface.active,
              ready: surface.link.ready,
              disposed: surface.link.isDisposed,
              ...(key !== undefined ? { sessionKey: key } : {}),
              received: { ...entry.received },
              posted: { ...entry.posted },
              webviewLogs: entry.webviewLogs.slice(),
              instrumented: entry.instrumented,
            };
          });
        },
        targetSlot: () => hub.target()?.slot,
        slots: () => registry.slots(),
        session: (slot) => registry.get(slot),
        sessions: () => registry.sessions(),
        record: (key) => registry.record(key),
      };
    },
  };
}
