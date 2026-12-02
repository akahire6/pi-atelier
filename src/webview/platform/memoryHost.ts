// An in-memory `HostConnection` for tests and the browser harness.
//
// It records every message the webview posts, lets the test (or the harness's mock host) deliver host messages
// with `emit`, and keeps `setState` data in memory (or in a caller-provided storage).

import type { Intent } from "@shared/protocol/intents";
import type { HostMsg, WebMsg } from "@shared/protocol/messages";
import type { HostConnection } from "./host";

export interface StateStorage {
  load(): unknown;
  save(state: unknown): void;
}

export class MemoryHost implements HostConnection {
  /** Every message the webview posted, oldest first. */
  readonly posted: WebMsg[] = [];
  private readonly handlers = new Set<(message: HostMsg) => void>();
  private readonly postListeners = new Set<(message: WebMsg) => void>();
  private state: unknown;

  constructor(private readonly storage?: StateStorage) {
    this.state = storage?.load();
  }

  post(message: WebMsg): void {
    this.posted.push(message);
    for (const listener of this.postListeners) listener(message);
  }

  listen(handler: (message: HostMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  getState(): unknown {
    return this.state;
  }

  setState(state: unknown): void {
    this.state = state;
    this.storage?.save(state);
  }

  /** Delivers a message to the webview, as the extension host would. */
  emit(message: HostMsg): void {
    for (const handler of [...this.handlers]) handler(message);
  }

  /** Called for every message the webview posts (the harness's mock host reacts to them here). */
  onPost(listener: (message: WebMsg) => void): () => void {
    this.postListeners.add(listener);
    return () => this.postListeners.delete(listener);
  }

  /** The intents posted so far, without their envelopes. */
  intents(): Intent[] {
    return this.posted.flatMap((message) => (message.type === "intent" ? [message.intent] : []));
  }

  /** The most recent posted intent of a kind, with its request id. */
  lastIntent<K extends Intent["kind"]>(kind: K): { reqId?: string; intent: Extract<Intent, { kind: K }> } | undefined {
    for (let i = this.posted.length - 1; i >= 0; i--) {
      const message = this.posted[i];
      if (message?.type === "intent" && message.intent.kind === kind) {
        return {
          ...(message.reqId === undefined ? {} : { reqId: message.reqId }),
          intent: message.intent as Extract<Intent, { kind: K }>,
        };
      }
    }
    return undefined;
  }

  /** Messages of one type posted so far. */
  postedOfType<T extends WebMsg["type"]>(type: T): Extract<WebMsg, { type: T }>[] {
    return this.posted.filter((message): message is Extract<WebMsg, { type: T }> => message.type === type);
  }

  clearPosted(): void {
    this.posted.length = 0;
  }
}
