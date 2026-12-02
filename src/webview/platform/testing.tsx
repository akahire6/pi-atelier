// Test utilities for webview components (Vitest + happy-dom). Not part of the production bundle.
//
//   // @vitest-environment happy-dom
//   import { renderWithStore } from "../platform/testing";
//   const view = renderWithStore(readySnapshot("t"), <MyCard />);
//   view.emit({ type: "deltas", sessionKey: "t", from: 0, to: 1, deltas: [...] });
//   expect(view.host.lastIntent("abort")).toBeDefined();
//   view.unmount();

import type { HostMsg, InitPayload, UiConfig } from "@shared/protocol/messages";
import { DEFAULT_UI_CONFIG } from "@shared/protocol/messages";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultInitPayload } from "./init";
import { MemoryHost } from "./memoryHost";
import type { PersistedUiState } from "./persist";
import { createPlatform, type Platform } from "./platform";
import { PlatformProvider } from "./react";

export { MemoryHost, MemoryHost as FakeHost } from "./memoryHost";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface TestPlatformOptions {
  init?: Partial<Omit<InitPayload, "config">>;
  config?: Partial<UiConfig>;
  /** Persisted local state the page "restores" (draft, expansion overrides, scroll anchor). */
  persisted?: Partial<PersistedUiState>;
  now?: () => number;
}

/** A started platform on a `MemoryHost`. When `snapshot` is given, the host has already sent it. */
export function createTestPlatform(
  snapshot: ChatSnapshot | null = null,
  options: TestPlatformOptions = {},
): { platform: Platform; host: MemoryHost } {
  const host = new MemoryHost();
  if (options.persisted)
    host.setState({ v: 1, sessionKey: null, expanded: {}, scrollAnchor: null, ...options.persisted });
  const init = defaultInitPayload({ ...options.init, config: { ...DEFAULT_UI_CONFIG, ...options.config } });
  const platform = createPlatform({
    host,
    init,
    observeTheme: false,
    doc: null,
    persistDelayMs: 0,
    ...(options.now ? { now: options.now } : {}),
  });
  platform.start();
  if (snapshot) host.emit({ type: "snapshot", snapshot });
  return { platform, host };
}

export interface Rendered {
  container: HTMLElement;
  platform: Platform;
  host: MemoryHost;
  /** Delivers a host message inside `act`. */
  emit(message: HostMsg): void;
  /** Answers the latest request of an intent kind inside `act`. */
  reply(kind: string, data: unknown): Promise<void>;
  rerender(ui: ReactNode): void;
  unmount(): void;
}

/** Renders `ui` inside a `PlatformProvider` whose store holds `snapshot`. */
export function renderWithStore(
  snapshot: ChatSnapshot | null,
  ui: ReactNode,
  options: TestPlatformOptions = {},
): Rendered {
  const { platform, host } = createTestPlatform(snapshot, options);
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = createRoot(container);
  const render = (node: ReactNode) => {
    act(() => {
      root?.render(<PlatformProvider platform={platform}>{node}</PlatformProvider>);
    });
  };
  render(ui);
  return {
    container,
    platform,
    host,
    emit(message) {
      act(() => host.emit(message));
    },
    async reply(kind, data) {
      const reqId = findReqId(host, kind);
      if (!reqId) throw new Error(`no pending request of kind ${kind}`);
      await act(async () => {
        host.emit({ type: "reply", reqId, ok: true, data });
      });
    },
    rerender: render,
    unmount() {
      act(() => root?.unmount());
      root = null;
      container.remove();
      platform.dispose();
    },
  };
}

function findReqId(host: MemoryHost, kind: string): string | undefined {
  for (let i = host.posted.length - 1; i >= 0; i--) {
    const message = host.posted[i];
    if (message?.type === "intent" && message.intent.kind === kind && message.reqId) return message.reqId;
  }
  return undefined;
}

/** Lets pending promises (replies, lazy loads) settle inside `act`. */
export async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}
