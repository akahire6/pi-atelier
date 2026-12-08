// Request / reply correlation for intents that expect an answer.
//
// `request(intent)` posts `{ type: "intent", reqId, intent }` and resolves with the `data` of the `reply` carrying
// the same `reqId`. It rejects with a `RequestError` when the host answers `ok: false`, when no reply arrives in
// time, or when the platform is disposed. Never show `RequestError.detail` to the user: it is raw log text.

import type { Intent, IntentReply, ReplyErrorCode } from "@shared/protocol/intents";
import type { HostMsg, WebMsg } from "@shared/protocol/messages";

/** The host's error codes plus the two the webview produces itself. */
export type RequestErrorCode = ReplyErrorCode | "timeout" | "disposed";

export class RequestError extends Error {
  constructor(
    readonly code: RequestErrorCode,
    /** Raw detail for logs. Not localized; never shown in the UI. */
    readonly detail: string,
    readonly intentKind: Intent["kind"],
  ) {
    super(`${intentKind}: ${code}${detail ? ` (${detail})` : ""}`);
    this.name = "RequestError";
  }
}

export function isRequestError(value: unknown): value is RequestError {
  return value instanceof RequestError;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface RequestOptions {
  /**
   * Defaults to 30 s, or no limit for intents the host answers only when the work is done (`waitsForCompletion`).
   * `null` waits for the reply however long it takes.
   */
  timeoutMs?: number | null;
}

/**
 * Intents the host answers when the work they start has finished, which can take minutes: a `!command`, a
 * compaction, and a `/command` sent as text (Pi answers an extension command when it returns). A client timeout
 * would report a failure while the work goes on (correctness review F9). A rewind may stop at a modal question
 * (files changed outside the agent, other chats' changes) for as long as the user takes to answer it.
 */
export function waitsForCompletion(intent: Intent): boolean {
  switch (intent.kind) {
    case "bash":
    case "compact":
    case "rewind":
      return true;
    case "slash.run":
      return intent.name === "compact";
    case "send":
      return intent.text.trimStart().startsWith("/");
    default:
      return false;
  }
}

type ReplyMsg = Extract<HostMsg, { type: "reply" }>;

interface Pending {
  kind: Intent["kind"];
  resolve(data: unknown): void;
  reject(error: RequestError): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class RequestTracker {
  private readonly pending = new Map<string, Pending>();
  private counter = 0;
  private readonly prefix: string;

  constructor(
    private readonly post: (message: WebMsg) => void,
    prefix?: string,
  ) {
    this.prefix = prefix ?? Math.random().toString(36).slice(2, 8);
  }

  /** Number of requests still waiting for a reply. */
  get size(): number {
    return this.pending.size;
  }

  request<I extends Intent>(intent: I, options: RequestOptions = {}): Promise<IntentReply<I["kind"]>> {
    const reqId = `${this.prefix}-${++this.counter}`;
    const timeoutMs =
      options.timeoutMs !== undefined
        ? options.timeoutMs
        : waitsForCompletion(intent)
          ? null
          : DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<IntentReply<I["kind"]>>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              if (!this.pending.delete(reqId)) return;
              reject(new RequestError("timeout", `no reply after ${timeoutMs} ms`, intent.kind));
            }, timeoutMs);
      this.pending.set(reqId, {
        kind: intent.kind,
        resolve: (data) => resolve(data as IntentReply<I["kind"]>),
        reject,
        timer,
      });
      this.post({ type: "intent", reqId, intent });
    });
  }

  /** Settles the request a reply belongs to. Returns false for unknown (late or foreign) ids. */
  settle(reply: ReplyMsg): boolean {
    const entry = this.pending.get(reply.reqId);
    if (!entry) return false;
    this.pending.delete(reply.reqId);
    clearTimeout(entry.timer);
    if (reply.ok) entry.resolve(reply.data);
    else entry.reject(new RequestError(reply.error.code, reply.error.message, entry.kind));
    return true;
  }

  /** Rejects everything still pending (the webview is going away). */
  dispose(): void {
    for (const [reqId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new RequestError("disposed", "the webview was disposed", entry.kind));
      this.pending.delete(reqId);
    }
  }
}
