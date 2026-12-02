// The settings webview's connection to the extension host. Same shape as the chat's (platform/host.ts) but for the
// settings contract (src/shared/protocol/settings.ts): `snapshot`, `patch`, `reply` and `reveal` arrive; `ready` and
// `intent` leave. `createVsCodeSettingsHost` is the only place in this bundle that calls `acquireVsCodeApi()`.

import type { SettingsHostMsg, SettingsWebMsg } from "@shared/protocol/settings";

export interface SettingsHost {
  post(message: SettingsWebMsg): void;
  /** Subscribes to messages from the extension host. Returns an unsubscribe function. */
  listen(handler: (message: SettingsHostMsg) => void): () => void;
  /** State kept by VS Code for this panel (tab, unsaved edits). Also read by the host's panel serializer. */
  getState(): unknown;
  setState(state: unknown): void;
}

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

const TYPES: ReadonlySet<string> = new Set(["snapshot", "patch", "reply", "reveal"]);

/** Cheap structural check: other code in the page could post messages too. */
export function isSettingsHostMsg(value: unknown): value is SettingsHostMsg {
  if (value === null || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && TYPES.has(type);
}

export function createVsCodeSettingsHost(win: Window = window): SettingsHost {
  const acquire = (globalThis as { acquireVsCodeApi?: () => VsCodeApi }).acquireVsCodeApi;
  if (typeof acquire !== "function") throw new Error("acquireVsCodeApi is not available: not running in a webview");
  const api = acquire();
  return {
    post: (message) => api.postMessage(message),
    listen(handler) {
      const onMessage = (event: MessageEvent) => {
        if (isSettingsHostMsg(event.data)) handler(event.data);
      };
      win.addEventListener("message", onMessage);
      return () => win.removeEventListener("message", onMessage);
    },
    getState: () => api.getState(),
    setState: (state) => api.setState(state),
  };
}

/** An in-memory host for tests and the harness: records what the webview posts, delivers what you emit. */
export class MemorySettingsHost implements SettingsHost {
  readonly posted: SettingsWebMsg[] = [];
  private readonly handlers = new Set<(message: SettingsHostMsg) => void>();
  private state: unknown;
  /** Called for every posted message (the harness answers intents here). */
  onPost: ((message: SettingsWebMsg) => void) | undefined;

  post(message: SettingsWebMsg): void {
    this.posted.push(message);
    this.onPost?.(message);
  }
  listen(handler: (message: SettingsHostMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
  getState(): unknown {
    return this.state;
  }
  setState(state: unknown): void {
    this.state = state;
  }
  emit(message: SettingsHostMsg): void {
    for (const handler of [...this.handlers]) handler(message);
  }
  intents(): Extract<SettingsWebMsg, { type: "intent" }>[] {
    return this.posted.filter((m): m is Extract<SettingsWebMsg, { type: "intent" }> => m.type === "intent");
  }
  lastIntent(name: string): Extract<SettingsWebMsg, { type: "intent" }> | undefined {
    return this.intents()
      .filter((m) => m.name === name)
      .at(-1);
  }
}
