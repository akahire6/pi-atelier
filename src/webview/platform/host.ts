// The webview's connection to the extension host.
//
// Everything that talks to VS Code goes through `HostConnection`, so tests and the browser harness can swap in
// an in-memory host (see `MemoryHost` in ./memoryHost). `createVsCodeHost` is the only place in the webview that
// calls `acquireVsCodeApi()`, and it calls it at most once per page (VS Code throws on a second call).

import type { HostMsg, WebMsg } from "@shared/protocol/messages";

export interface HostConnection {
  /** Posts a message to the extension host. */
  post(message: WebMsg): void;
  /** Subscribes to messages from the host. Returns an unsubscribe function. */
  listen(handler: (message: HostMsg) => void): () => void;
  /** State saved for this webview with `setState` (survives the view being hidden and restored). */
  getState(): unknown;
  setState(state: unknown): void;
}

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

let vscodeApi: VsCodeApi | null = null;

/** Returns the page's VS Code API object, acquiring it on first use. Throws outside a VS Code webview. */
function acquireApi(): VsCodeApi {
  if (vscodeApi) return vscodeApi;
  const acquire = (globalThis as { acquireVsCodeApi?: () => VsCodeApi }).acquireVsCodeApi;
  if (typeof acquire !== "function") throw new Error("acquireVsCodeApi is not available: not running in a webview");
  vscodeApi = acquire();
  return vscodeApi;
}

/** True when the page runs inside a VS Code webview. */
export function isVsCodeWebview(): boolean {
  return vscodeApi !== null || typeof (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === "function";
}

const HOST_MSG_TYPES: ReadonlySet<string> = new Set(["snapshot", "deltas", "reply", "config", "ui"]);

/** Cheap structural check: the host is trusted, but other code in the page could post messages too. */
export function isHostMsg(value: unknown): value is HostMsg {
  if (value === null || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && HOST_MSG_TYPES.has(type);
}

/** The real host connection, backed by `acquireVsCodeApi()` and the window `message` event. */
export function createVsCodeHost(win: Window = window): HostConnection {
  const api = acquireApi();
  return {
    post: (message) => api.postMessage(message),
    listen(handler) {
      const onMessage = (event: MessageEvent) => {
        if (isHostMsg(event.data)) handler(event.data);
      };
      win.addEventListener("message", onMessage);
      return () => win.removeEventListener("message", onMessage);
    },
    getState: () => api.getState(),
    setState: (state) => api.setState(state),
  };
}
