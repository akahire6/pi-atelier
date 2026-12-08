// `PiConnection` over a `PiTransport`: command ids, response correlation, per-command timeouts, and ordered
// dispatch of session events and extension UI requests (core.md 3.4).

import { encodeJsonLine, type JsonlItem } from "@shared/protocol/jsonl";
import {
  classifyRecord,
  type PiEvent,
  type RpcCommandParams,
  type RpcCommandType,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type RpcResponse,
  type RpcResult,
} from "@shared/protocol/pi-rpc";
import {
  type Logger,
  PiCommandError,
  type PiConnection,
  PiConnectionClosedError,
  type PiExitInfo,
  PiTimeoutError,
  type Unsubscribe,
} from "../ports";
import type { PiTransport, ShutdownTimings, TransportExit } from "./transport";

/** Default deadline for commands that Pi answers right away (state queries, setters). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * Per-command default deadlines. `null` means no deadline: these responses legitimately take as long as a
 * model call, a user decision or a user command does, and a timeout would report a failure for a command
 * that Pi is still carrying out. Callers can always pass `timeoutMs` explicitly.
 */
export const COMMAND_TIMEOUTS: { readonly [K in RpcCommandType]?: number | null } = {
  // Answered only once the session is idle. A hook waiting on a dialog delays it without bound (core.md 3.5, 4.9).
  abort: null,
  // Summarizes the session with a model call.
  compact: null,
  // Runs a user command to completion; it is cancelled with `abort_bash`, not by a deadline.
  bash: null,
  // The response comes after "preflight": input handlers, and for an extension command (`/name`, including bridge
  // ops) after its handler finished, which may wait on a dialog or a model call (bridge `navigate` with a summary).
  prompt: null,
  steer: null,
  follow_up: null,
  // Session switches run extension `session_before_*` handlers, which may ask the user.
  new_session: null,
  switch_session: null,
  fork: null,
  clone: null,
  // Can be large on long sessions.
  get_entries: 120_000,
  get_messages: 120_000,
  get_tree: 120_000,
  get_fork_messages: 120_000,
  export_html: 120_000,
  get_available_models: 60_000,
};

/** The deadline used for `type` when the caller gives none; `undefined` means none. */
export function defaultTimeoutFor(type: string): number | undefined {
  const value = (COMMAND_TIMEOUTS as Record<string, number | null | undefined>)[type];
  if (value === null) return undefined;
  return value ?? DEFAULT_COMMAND_TIMEOUT_MS;
}

function effectiveTimeout(type: string, requested: number | undefined): number | undefined {
  const value = requested ?? defaultTimeoutFor(type);
  // 0, negative, NaN and Infinity all mean "no deadline".
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface RpcConnectionOptions {
  logger: Logger;
  /** Prefix of generated command ids. Default "pia-". */
  idPrefix?: string;
  /** Shutdown timings used by `dispose()`. */
  shutdown?: ShutdownTimings;
  /** Records kept while nobody listens yet (see `RpcConnection`). Default 10 000. */
  holdLimit?: number;
}

interface PendingRequest {
  type: string;
  resolve(data: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout | undefined;
}

type Delivery = { kind: "event"; event: PiEvent } | { kind: "ui"; request: RpcExtensionUIRequest };

class ListenerSet<T> {
  private readonly entries = new Set<{ fn: (value: T) => void }>();
  get size(): number {
    return this.entries.size;
  }
  add(fn: (value: T) => void): Unsubscribe {
    const entry = { fn };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }
  /** Calls every listener; one that throws is logged and does not stop the others. */
  emit(value: T, onError: (error: unknown) => void): void {
    for (const entry of [...this.entries]) {
      if (!this.entries.has(entry)) continue; // unsubscribed by an earlier listener
      try {
        entry.fn(value);
      } catch (error) {
        onError(error);
      }
    }
  }
  clear(): void {
    this.entries.clear();
  }
}

const RECENT_TIMEOUTS = 200;

/** The start of a response record (`{"id":"…","type":"response",…`, the order Pi writes them in). */
const RESPONSE_HEAD = /^\s*\{\s*"id"\s*:\s*"[^"\\]*"\s*,\s*"type"\s*:\s*"response"/;
const RESPONSE_ID = /^\s*\{\s*"id"\s*:\s*"([^"\\]*)"/;

/**
 * A live connection to one `pi --mode rpc` process.
 *
 * Ordering: session events and extension UI requests reach their listeners synchronously, one record at a
 * time, in stdout order. Responses settle their promises as they are read (they are not ordered, core.md 3.4).
 *
 * Early records: Pi writes the `session_start` traffic of its extensions (the bridge hello among it) before it
 * answers the first command [live]. Records that arrive while nobody has subscribed to `onEvent` or
 * `onUiRequest` yet are therefore held, and delivered in order on the next macrotask after the first such
 * subscription. Subscribe every listener synchronously right after `launch()` resolves to receive all of them.
 */
export class RpcConnection implements PiConnection {
  private readonly logger: Logger;
  private readonly idPrefix: string;
  private readonly shutdownTimings: ShutdownTimings | undefined;
  private readonly holdLimit: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly recentlyTimedOut: string[] = [];
  private readonly eventListeners = new ListenerSet<PiEvent>();
  private readonly uiListeners = new ListenerSet<RpcExtensionUIRequest>();
  private readonly exitListeners = new ListenerSet<PiExitInfo>();
  private readonly stderrListeners = new ListenerSet<string>();
  private nextId = 0;
  private held: Delivery[] | undefined = [];
  private releaseScheduled = false;
  private droppedWhileHeld = 0;
  private closing = false;
  private exitInfoValue: PiExitInfo | undefined;
  private disposePromise: Promise<void> | undefined;
  private readonly unsubscribeTransport: Unsubscribe[];

  constructor(
    private readonly transport: PiTransport,
    options: RpcConnectionOptions,
  ) {
    this.logger = options.logger;
    this.idPrefix = options.idPrefix ?? "pia-";
    this.shutdownTimings = options.shutdown;
    this.holdLimit = Math.max(1, options.holdLimit ?? 10_000);
    this.unsubscribeTransport = [
      transport.onItem((item) => this.onItem(item)),
      transport.onStderrLine((line) =>
        this.stderrListeners.emit(line, (error) => this.listenerFailed("stderr", error)),
      ),
      transport.onExit((exit) => this.onTransportExit(exit)),
    ];
    if (transport.exit) this.onTransportExit(transport.exit);
  }

  get alive(): boolean {
    return this.exitInfoValue === undefined && !this.closing;
  }

  get pid(): number | undefined {
    return this.transport.pid;
  }

  /** How the process ended; undefined while it runs. */
  get exitInfo(): PiExitInfo | undefined {
    return this.exitInfoValue;
  }

  /** The OS error when the process could not be started or its pipes failed (for example ENOENT). */
  get exitError(): Error | undefined {
    return this.transport.exit?.error;
  }

  /** The last lines Pi wrote to stderr. */
  stderrTail(): string {
    return this.transport.stderrTail();
  }

  request<T extends RpcCommandType>(
    type: T,
    params: RpcCommandParams<T>,
    options?: { timeoutMs?: number },
  ): Promise<RpcResult<T>> {
    if (!this.alive) return Promise.reject(new PiConnectionClosedError(this.closedMessage(type)));
    const id = `${this.idPrefix}${++this.nextId}`;
    let line: string;
    try {
      // `id` and `type` last, so stray keys in `params` cannot change them.
      line = encodeJsonLine({ ...(params as object), id, type });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return new Promise<RpcResult<T>>((resolve, reject) => {
      const timeoutMs = effectiveTimeout(type, options?.timeoutMs);
      const entry: PendingRequest = {
        type,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer: undefined,
      };
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          if (this.pending.get(id) !== entry) return;
          this.pending.delete(id);
          this.recentlyTimedOut.push(id);
          if (this.recentlyTimedOut.length > RECENT_TIMEOUTS) this.recentlyTimedOut.shift();
          reject(new PiTimeoutError(type, timeoutMs));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      if (!this.transport.write(line)) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new PiConnectionClosedError(this.closedMessage(type)));
      }
    });
  }

  onEvent(listener: (event: PiEvent) => void): Unsubscribe {
    const unsubscribe = this.eventListeners.add(listener);
    this.scheduleRelease();
    return unsubscribe;
  }

  onUiRequest(listener: (request: RpcExtensionUIRequest) => void): Unsubscribe {
    const unsubscribe = this.uiListeners.add(listener);
    this.scheduleRelease();
    return unsubscribe;
  }

  respondUi(response: RpcExtensionUIResponse): void {
    if (!this.alive) {
      this.logger.debug(`Dropped an extension UI response for ${response.id}: the Pi process is not running`);
      return;
    }
    try {
      this.transport.write(encodeJsonLine(response));
    } catch (error) {
      this.logger.error("Could not encode an extension UI response", error);
    }
  }

  onExit(listener: (info: PiExitInfo) => void): Unsubscribe {
    const info = this.exitInfoValue;
    if (info) {
      // Late subscribers still learn about the exit, but never synchronously inside `onExit()`.
      queueMicrotask(() => listener(info));
      return () => {};
    }
    return this.exitListeners.add(listener);
  }

  onStderr(listener: (line: string) => void): Unsubscribe {
    return this.stderrListeners.add(listener);
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.closing = true;
      this.rejectAllPending((type) => new PiConnectionClosedError(`The Pi process is being stopped ("${type}")`));
      this.disposePromise = this.transport.shutdown(this.shutdownTimings).then(() => undefined);
    }
    return this.disposePromise;
  }

  // ---------------------------------------------------------------------------------------------------------

  private onItem(item: JsonlItem): void {
    switch (item.kind) {
      case "invalid":
        this.logger.warn(`Skipped a line from Pi that is not JSON (${item.bytes} bytes): ${item.error}`, item.preview);
        return;
      case "overflow":
        // core.md 3.4 suggests killing the process here; we skip the record instead and keep the session alive.
        this.logger.error(`Skipped a record from Pi that exceeded the size limit (${item.bytes}+ bytes)`);
        this.onOversizedRecord(item.head);
        return;
      case "record": {
        const record = classifyRecord(item.value);
        switch (record.kind) {
          case "invalid":
            this.logger.warn(`Skipped a malformed record from Pi: ${record.reason}`);
            return;
          case "response":
            this.onResponse(record.response);
            return;
          case "ui":
            this.deliver({ kind: "ui", request: record.request });
            return;
          case "event":
            this.deliver({ kind: "event", event: record.event });
            return;
        }
      }
    }
  }

  private onResponse(response: RpcResponse): void {
    if (response.id === undefined) {
      const detail = response.success ? "" : `: ${response.error}`;
      this.logger.warn(`Pi sent a response without an id ("${response.command}")${detail}`);
      return;
    }
    const entry = this.pending.get(response.id);
    if (!entry) {
      if (this.recentlyTimedOut.includes(response.id)) {
        this.logger.debug(`Late response from Pi for "${response.command}" (${response.id}) after its timeout`);
      } else {
        this.logger.warn(`Pi sent a response with an unknown id ${response.id} ("${response.command}")`);
      }
      return;
    }
    this.pending.delete(response.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (response.success) entry.resolve(response.data);
    else entry.reject(new PiCommandError(entry.type, response.error));
  }

  /**
   * A record too large to read was skipped. When it was the response to a waiting request (Pi writes `id` and
   * `type` first), that request fails now instead of waiting for a deadline it may not have.
   */
  private onOversizedRecord(head: string): void {
    if (!RESPONSE_HEAD.test(head)) return;
    const id = RESPONSE_ID.exec(head)?.[1];
    const entry = id === undefined ? undefined : this.pending.get(id);
    if (id === undefined || !entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(new PiCommandError(entry.type, "the response was larger than the size limit and was dropped"));
  }

  private deliver(delivery: Delivery): void {
    if (this.held) {
      this.held.push(delivery);
      if (this.held.length > this.holdLimit) {
        this.held.shift();
        if (this.droppedWhileHeld++ === 0) {
          this.logger.warn(`Nobody is listening to the Pi connection; dropping its oldest records`);
        }
      }
      return;
    }
    this.dispatch(delivery);
  }

  private dispatch(delivery: Delivery): void {
    if (delivery.kind === "event") {
      this.eventListeners.emit(delivery.event, (error) => this.listenerFailed(`event "${delivery.event.type}"`, error));
    } else {
      this.uiListeners.emit(delivery.request, (error) =>
        this.listenerFailed(`extension UI request "${delivery.request.method}"`, error),
      );
    }
  }

  private scheduleRelease(): void {
    if (!this.held || this.releaseScheduled) return;
    this.releaseScheduled = true;
    setImmediate(() => {
      const held = this.held ?? [];
      this.held = undefined;
      for (const delivery of held) this.dispatch(delivery);
    });
  }

  private listenerFailed(what: string, error: unknown): void {
    this.logger.error(`A Pi connection listener threw while handling ${what}`, error);
  }

  private onTransportExit(exit: TransportExit): void {
    if (this.exitInfoValue) return;
    const info: PiExitInfo = {
      code: exit.code,
      signal: exit.signal,
      expected: this.closing,
      stderrTail: this.transport.stderrTail(),
    };
    this.exitInfoValue = info;
    if (exit.error) this.logger.error(`The Pi process failed: ${exit.error.message}`);
    this.rejectAllPending((type) => new PiConnectionClosedError(this.closedMessage(type)));
    for (const unsubscribe of this.unsubscribeTransport ?? []) unsubscribe();
    this.exitListeners.emit(info, (error) => this.listenerFailed("exit", error));
    this.exitListeners.clear();
  }

  private rejectAllPending(makeError: (type: string) => Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(makeError(entry.type));
    }
  }

  private closedMessage(type: string): string {
    const info = this.exitInfoValue;
    if (!info) return `The Pi process is not running ("${type}")`;
    const how = info.signal ? `signal ${info.signal}` : `exit code ${info.code}`;
    const tail = info.stderrTail.trim();
    return `The Pi process exited (${how}) before answering "${type}"${tail ? `\n${tail}` : ""}`;
  }
}
