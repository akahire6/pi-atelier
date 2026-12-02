// Host side of bridge protocol v1 (docs/design/core.md section 4) for one PiConnection.
//
// It sorts the connection's extension-UI traffic into bridge statuses (hello / result / event), bridge gate
// dialogs, and everything else (passed through untouched), exposes gates as PendingGate, and runs ops by
// sending `/pia <json>` as a prompt.
//
// Robustness decisions:
//  - Before every op it checks with `get_commands` that `/pia` is registered. Without the bridge, Pi would
//    send the op text (token included) to the model as a user prompt.
//  - A prompt disposition other than `handled`, a failed prompt, or a missing result all mean "the bridge is
//    gone": the op rejects with BridgeGoneError and the caller must stop the process.
//  - `reload` only succeeds when a new hello arrived: the old runtime answers even when the bridge did not
//    come back (observed with Pi 1.0.2, see test/e2e/bridge.test.ts).
//  - Pi emits the startup hello before it reads stdin, so a connection that is handed over after its first
//    response has already passed it. If no hello arrived after a short delay, the bridge is probed with a
//    `ping` (allowed before the hello only after `get_commands` shows the bridge); the bridge answers a
//    first-ever `ping` with a fresh hello.

import {
  type Body,
  BRIDGE_COMMAND,
  type BridgeConfig,
  type BridgeEventBody,
  type BridgeHello,
  type BridgeOp,
  type BridgeOpName,
  type BridgeOpResultMap,
  type BridgeResult,
  encodeGateReply,
  encodeOp,
  type GateReply,
  type GateRequest,
  isBridgeDialog,
  isBridgeStatus,
  parseGate,
  parseStatus,
} from "@shared/protocol/bridge";
import type { PiEvent, RpcExtensionUIRequest } from "@shared/protocol/pi-rpc";
import {
  BridgeGoneError,
  BridgeNotReadyError,
  BridgeOpError,
  type CreateHostBridge,
  type HostBridge,
  type Logger,
  type PendingGate,
  PiCommandError,
  type PiConnection,
  type Unsubscribe,
} from "../ports";

// The error classes live in ../ports so that sessions can tell them apart without importing this module.
export { BridgeGoneError, BridgeNotReadyError, BridgeOpError } from "../ports";

export interface HostBridgeOptions {
  token: string;
  logger: Logger;
  /** How long to wait for the first hello. Default 15 s. */
  helloTimeoutMs?: number;
  /** Delay before probing for a missed startup hello. Default 750 ms. */
  probeDelayMs?: number;
  /** How long to wait for an op result after the prompt response, in case of reordering. Default 2 s. */
  resultGraceMs?: number;
  /** Timeout of the prompt that carries an op. Default 120 s (10 min for a summarizing navigation). */
  opTimeoutMs?: number;
}

const DEFAULTS = {
  helloTimeoutMs: 15_000,
  probeDelayMs: 750,
  resultGraceMs: 2_000,
  opTimeoutMs: 120_000,
  summarizeTimeoutMs: 600_000,
};

class Emitter<T> {
  private readonly listeners = new Set<(value: T) => void>();
  constructor(
    private readonly logger: Logger,
    private readonly name: string,
  ) {}
  add(listener: (value: T) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(value: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(value);
      } catch (error) {
        this.logger.error(`HostBridge: ${this.name} listener threw`, error);
      }
    }
  }
  get size(): number {
    return this.listeners.size;
  }
  clear(): void {
    this.listeners.clear();
  }
}

class Gate implements PendingGate {
  private state: "pending" | "answered" | "gone" = "pending";
  private readonly goneListeners = new Set<() => void>();

  constructor(
    readonly request: GateRequest,
    readonly dialogId: string,
    private readonly send: (gate: Gate, reply: Body<GateReply>) => void,
    private readonly logger: Logger,
  ) {}

  get pending(): boolean {
    return this.state === "pending";
  }

  reply(reply: Body<GateReply>): void {
    if (this.state !== "pending") return;
    this.state = "answered";
    this.goneListeners.clear();
    this.send(this, reply);
  }

  onGone(listener: () => void): Unsubscribe {
    if (this.state === "gone") {
      listener();
      return () => {};
    }
    if (this.state === "answered") return () => {};
    this.goneListeners.add(listener);
    return () => {
      this.goneListeners.delete(listener);
    };
  }

  /** The gate ended without our answer (abort, process exit, the call finished). */
  markGone(): void {
    if (this.state !== "pending") return;
    this.state = "gone";
    const listeners = [...this.goneListeners];
    this.goneListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        this.logger.error("HostBridge: gate onGone listener threw", error);
      }
    }
  }
}

interface ResultWaiter {
  result?: BridgeResult;
  wake?: () => void;
}

export class HostBridgeImpl implements HostBridge {
  readonly ready: Promise<BridgeHello>;

  private readonly token: string;
  private readonly logger: Logger;
  private readonly settings: typeof DEFAULTS;
  private helloValue: BridgeHello | undefined;
  private helloSeq = 0;
  private readySettled = false;
  private resolveReady!: (hello: BridgeHello) => void;
  private rejectReady!: (error: Error) => void;
  private readonly helloEmitter: Emitter<BridgeHello>;
  private readonly gateEmitter: Emitter<PendingGate>;
  private readonly eventEmitter: Emitter<BridgeEventBody>;
  private readonly foreignEmitter: Emitter<RpcExtensionUIRequest>;
  private readonly gates = new Map<string, Gate>();
  private readonly results = new Map<string, ResultWaiter>();
  private readonly subscriptions: Unsubscribe[] = [];
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private probing = false;
  private opSeq = 0;
  private disposed = false;
  private exited = false;

  constructor(
    private readonly connection: PiConnection,
    options: HostBridgeOptions,
  ) {
    this.token = options.token;
    this.logger = options.logger;
    this.settings = {
      ...DEFAULTS,
      ...(options.helloTimeoutMs !== undefined ? { helloTimeoutMs: options.helloTimeoutMs } : {}),
      ...(options.probeDelayMs !== undefined ? { probeDelayMs: options.probeDelayMs } : {}),
      ...(options.resultGraceMs !== undefined ? { resultGraceMs: options.resultGraceMs } : {}),
      ...(options.opTimeoutMs !== undefined ? { opTimeoutMs: options.opTimeoutMs } : {}),
    };
    this.helloEmitter = new Emitter(this.logger, "hello");
    this.gateEmitter = new Emitter(this.logger, "gate");
    this.eventEmitter = new Emitter(this.logger, "event");
    this.foreignEmitter = new Emitter(this.logger, "foreign UI request");

    this.ready = new Promise<BridgeHello>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Callers may never await `ready`; a rejection must not surface as unhandled.
    this.ready.catch(() => undefined);

    // Subscribe synchronously, inside the factory call: PiConnection replays the records Pi wrote before
    // `launch()` resolved (the startup hello among them) on the macrotask after the first subscription.
    this.subscriptions.push(
      connection.onUiRequest((request) => this.handleUiRequest(request)),
      connection.onEvent((event) => this.handleEvent(event)),
      connection.onExit(() => this.handleExit()),
    );

    if (!connection.alive) {
      this.handleExit();
      return;
    }
    this.helloTimer = setTimeout(() => {
      this.failReady(new BridgeGoneError(`The bridge did not say hello within ${this.settings.helloTimeoutMs} ms`));
    }, this.settings.helloTimeoutMs);
    this.probeTimer = setTimeout(() => {
      void this.probe();
    }, this.settings.probeDelayMs);
  }

  // -- HostBridge ---------------------------------------------------------------------------------------

  get hello(): BridgeHello | undefined {
    return this.helloValue;
  }

  get hasPendingGates(): boolean {
    for (const gate of this.gates.values()) if (gate.pending) return true;
    return false;
  }

  onHello(listener: (hello: BridgeHello) => void): Unsubscribe {
    return this.helloEmitter.add(listener);
  }

  onGate(listener: (gate: PendingGate) => void): Unsubscribe {
    return this.gateEmitter.add(listener);
  }

  onEvent(listener: (event: BridgeEventBody) => void): Unsubscribe {
    return this.eventEmitter.add(listener);
  }

  onForeignUiRequest(listener: (request: RpcExtensionUIRequest) => void): Unsubscribe {
    return this.foreignEmitter.add(listener);
  }

  async op<N extends BridgeOpName>(op: Extract<BridgeOp, { name: N }>): Promise<BridgeOpResultMap[N]> {
    if (this.disposed || this.exited) throw new BridgeGoneError("The Pi process is gone");
    if (!this.helloValue) throw new BridgeNotReadyError();
    return (await this.sendOp(op)) as BridgeOpResultMap[N];
  }

  async configure(patch: Partial<BridgeConfig>): Promise<void> {
    await this.op({ name: "config", config: patch });
  }

  /**
   * Used to stop a run: the denials carry `terminate`, so Pi does not call the model again for this batch
   * even if the `abort` that follows arrives a moment later (observed: without it, Pi can start one more
   * model request in between).
   */
  denyAllPending(reason: string): void {
    for (const gate of [...this.gates.values()]) {
      if (gate.pending) gate.reply({ t: "gateReply", d: "deny", reason, terminate: true });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimers();
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.failReady(new BridgeGoneError("The bridge connection was disposed"));
    this.retireAllGates();
    this.wakeAllResults();
    this.helloEmitter.clear();
    this.gateEmitter.clear();
    this.eventEmitter.clear();
    this.foreignEmitter.clear();
  }

  // -- incoming -----------------------------------------------------------------------------------------

  private handleUiRequest(request: RpcExtensionUIRequest): void {
    if (this.disposed) return;
    if (isBridgeStatus(request)) {
      this.handleStatus((request as { statusText?: unknown }).statusText);
      return;
    }
    if (isBridgeDialog(request)) {
      this.handleGateDialog(request);
      return;
    }
    this.foreignEmitter.emit(request);
  }

  private handleStatus(statusText: unknown): void {
    if (statusText === undefined) return; // a clear of the `pia` status: nothing to do
    const parsed = parseStatus(typeof statusText === "string" ? statusText : undefined, this.token);
    if (!parsed.ok) {
      this.logger.warn(
        `HostBridge: ignored a bridge status record (${parsed.error}${parsed.detail ? `: ${parsed.detail}` : ""})`,
      );
      return;
    }
    const message = parsed.value;
    switch (message.t) {
      case "hello":
        this.handleHello(message);
        return;
      case "result": {
        const waiter = this.results.get(message.id);
        if (!waiter) {
          this.logger.debug(`HostBridge: result for unknown op ${message.id}`);
          return;
        }
        waiter.result = message;
        waiter.wake?.();
        return;
      }
      case "event":
        if (message.event.name === "log") {
          const text = `bridge: ${message.event.message}`;
          if (message.event.level === "error") this.logger.error(text);
          else if (message.event.level === "warning") this.logger.warn(text);
          else this.logger.info(text);
        }
        this.eventEmitter.emit(message.event);
        return;
    }
  }

  private handleHello(hello: BridgeHello): void {
    if (this.probing && this.helloValue && JSON.stringify(hello) === JSON.stringify(this.helloValue)) {
      this.logger.debug("HostBridge: dropped a duplicate hello caused by the probe");
      return;
    }
    this.helloValue = hello;
    this.helloSeq++;
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
    if (!this.readySettled) {
      this.readySettled = true;
      if (this.helloTimer) clearTimeout(this.helloTimer);
      this.helloTimer = undefined;
      this.resolveReady(hello);
    }
    this.helloEmitter.emit(hello);
  }

  private handleGateDialog(request: RpcExtensionUIRequest): void {
    const title = String((request as { title?: unknown }).title ?? "");
    const placeholder = (request as { placeholder?: unknown }).placeholder;
    const parsed = parseGate(title, typeof placeholder === "string" ? placeholder : undefined, this.token);
    if (!parsed.ok) {
      this.logger.warn(
        `HostBridge: cancelled an invalid bridge dialog (${parsed.error}${parsed.detail ? `: ${parsed.detail}` : ""})`,
      );
      this.respond({ type: "extension_ui_response", id: request.id, cancelled: true });
      return;
    }
    const gate = new Gate(parsed.value, request.id, (g, reply) => this.answerGate(g, reply), this.logger);
    this.gates.set(request.id, gate);
    if (this.gateEmitter.size === 0) {
      // Nobody can decide: fail closed rather than leave the agent waiting forever.
      this.logger.warn("HostBridge: a gate arrived with no gate listener; denying it");
      gate.reply({ t: "gateReply", d: "deny", reason: "Tool call blocked: no approval UI is available." });
      return;
    }
    this.gateEmitter.emit(gate);
  }

  private handleEvent(event: PiEvent): void {
    if (this.gates.size === 0) return;
    if (event.type === "agent_settled") {
      this.retireAllGates();
      return;
    }
    if (event.type === "tool_execution_end") {
      const id = (event as { toolCallId?: unknown }).toolCallId;
      if (typeof id !== "string") return;
      // The call ended (it was aborted, or the run moved on): its gate and the gates of calls it made are gone.
      for (const [dialogId, gate] of this.gates) {
        if (gate.request.toolCallId === id || gate.request.parentToolCallId === id) {
          this.gates.delete(dialogId);
          gate.markGone();
        }
      }
    }
  }

  private handleExit(): void {
    if (this.exited) return;
    this.exited = true;
    this.stopTimers();
    this.failReady(new BridgeGoneError("The Pi process exited before the bridge said hello"));
    this.retireAllGates();
    this.wakeAllResults();
  }

  // -- outgoing -----------------------------------------------------------------------------------------

  private answerGate(gate: Gate, reply: Body<GateReply>): void {
    this.gates.delete(gate.dialogId);
    this.respond({ type: "extension_ui_response", id: gate.dialogId, value: encodeGateReply(reply, this.token) });
  }

  private respond(response: Parameters<PiConnection["respondUi"]>[0]): void {
    try {
      this.connection.respondUi(response);
    } catch (error) {
      this.logger.warn("HostBridge: could not answer a dialog", error);
    }
  }

  private async bridgeCommandPresent(): Promise<boolean> {
    const { commands } = await this.connection.request("get_commands", {});
    return commands.some((command) => command.name === BRIDGE_COMMAND && command.source === "extension");
  }

  private async sendOp(op: BridgeOp): Promise<unknown> {
    const id = `op-${++this.opSeq}-${Date.now().toString(36)}`;
    const encoded = encodeOp(id, op, this.token);
    if (!encoded.ok) throw new BridgeOpError(op.name, `Invalid op (${encoded.error})`);
    if (!(await this.bridgeCommandPresent())) {
      throw new BridgeGoneError(`The /${BRIDGE_COMMAND} command is not registered: the bridge is not loaded`);
    }

    const waiter: ResultWaiter = {};
    this.results.set(id, waiter);
    const helloSeqBefore = this.helloSeq;
    const timeoutMs =
      op.name === "navigate" && op.summarize ? this.settings.summarizeTimeoutMs : this.settings.opTimeoutMs;
    try {
      let disposition: string;
      try {
        const data = await this.connection.request("prompt", { message: encoded.value }, { timeoutMs });
        disposition = data.disposition;
      } catch (error) {
        if (error instanceof PiCommandError) {
          throw new BridgeGoneError(`Pi did not run the bridge op ${op.name}: ${error.message}`);
        }
        throw error;
      }
      if (disposition !== "handled") {
        throw new BridgeGoneError(
          `Pi treated the bridge op ${op.name} as a prompt (${disposition}): the bridge is gone`,
        );
      }
      const result = await this.awaitResult(waiter);
      if (!result) {
        if (this.exited || this.disposed) throw new BridgeGoneError("The Pi process is gone");
        throw new BridgeGoneError(`The bridge did not answer the op ${op.name}`);
      }
      if (!result.ok) throw new BridgeOpError(op.name, result.error);
      if (op.name === "reload" && this.helloSeq === helloSeqBefore) {
        throw new BridgeGoneError("No hello after reload: the bridge did not come back");
      }
      return result.data ?? {};
    } finally {
      this.results.delete(id);
    }
  }

  /** The result normally precedes the prompt response; allow a short grace period anyway. */
  private awaitResult(waiter: ResultWaiter): Promise<BridgeResult | undefined> {
    if (waiter.result || this.exited || this.disposed) return Promise.resolve(waiter.result);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiter.wake = undefined;
        resolve(waiter.result);
      }, this.settings.resultGraceMs);
      waiter.wake = () => {
        clearTimeout(timer);
        waiter.wake = undefined;
        resolve(waiter.result);
      };
    });
  }

  private async probe(): Promise<void> {
    this.probeTimer = undefined;
    if (this.helloValue || this.disposed || this.exited) return;
    try {
      this.logger.info("HostBridge: no hello yet; probing the bridge");
      this.probing = true;
      // sendOp checks first that /pia is registered, so nothing reaches the model if the bridge is absent.
      await this.sendOp({ name: "ping" });
    } catch (error) {
      this.logger.warn(`HostBridge: hello probe failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.probing = false;
    }
  }

  // -- helpers ------------------------------------------------------------------------------------------

  private failReady(error: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.logger.error(`HostBridge: ${error.message}`);
    this.rejectReady(error);
  }

  private stopTimers(): void {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.helloTimer = undefined;
    this.probeTimer = undefined;
  }

  private retireAllGates(): void {
    const gates = [...this.gates.values()];
    this.gates.clear();
    for (const gate of gates) gate.markGone();
  }

  private wakeAllResults(): void {
    for (const waiter of this.results.values()) waiter.wake?.();
  }
}

export const createHostBridge: CreateHostBridge = (connection, options) => new HostBridgeImpl(connection, options);
