// The harness's mock extension host. It plays a scenario the way the real host would talk to the webview:
//
//   ready   → full snapshot (then playback starts)
//   ticks   → every 40 ms, the steps that are due are coalesced into ONE `deltas` batch (like the host's flush)
//   resync  → full snapshot of the host's own copy
//   intents → logged; requests get canned replies; common intents also change the state (approvals resolve,
//             dialogs close, sending adds a user row and a canned streamed answer, …) so lanes can click around.
//
// The host keeps an authoritative snapshot and applies every delta it sends, exactly like the extension does.
// Its clock (`now()`) runs on the fixtures' timeline (T0 + elapsed × speed) so elapsed timers look right.

import { applyDeltas, coalesceDeltas, findRowIndex, findTool, type UiDelta } from "@shared/protocol/delta";
import { type Scenario, T0 } from "@shared/protocol/fixtures";
import type { Intent, ReplyErrorCode } from "@shared/protocol/intents";
import type { UiAction, UiConfig, WebMsg } from "@shared/protocol/messages";
import { DEFAULT_UI_CONFIG } from "@shared/protocol/messages";
import type { AssistantRowVM, ChatSnapshot, ImageRef, ResultBlock, UserRowVM } from "@shared/protocol/viewmodel";
import { MemoryHost, type StateStorage } from "../platform/memoryHost";
import { MODEL_OPTIONS, mentionItems, STREAM_TEXT, sampleBody, samplePng } from "./cannedData";
import type { HarnessSource } from "./sources";

export interface IntentLogEntry {
  id: number;
  /** Wall-clock time. */
  at: number;
  reqId?: string;
  intent: Intent;
  reply?: { ok: true; data: unknown } | { ok: false; code: ReplyErrorCode };
}

export interface PlayerState {
  sourceId: string;
  playing: boolean;
  /** Scenario milliseconds played. */
  elapsed: number;
  /** Time of the last step. */
  duration: number;
  stepIndex: number;
  stepCount: number;
  seq: number;
  speed: number;
  tokPerSec: number;
  dropNext: boolean;
  resyncs: number;
  batches: number;
}

export interface ScenarioHostOptions {
  source: HarnessSource;
  /** Start playing when the webview posts `ready`. Default true. */
  autoplay?: boolean;
  /** Apply every step at or before this time before the first snapshot (the gallery's frozen states). */
  startAt?: number;
  speed?: number;
  tokPerSec?: number;
  config?: UiConfig;
  storage?: StateStorage;
  /** Reply latency in ms. */
  latencyMs?: number;
}

const TICK_MS = 40;
/** Characters per token for the synthetic stream (English-ish text). */
const CHARS_PER_TOKEN = 4;

interface Stream {
  rowId: string;
  index: number;
  remaining: string;
  carry: number;
  /** Synthetic sources stream forever: start a new turn when one finishes. */
  endless: boolean;
}

export class ScenarioHost extends MemoryHost {
  readonly source: HarnessSource;
  private scenario: Scenario;
  private snapshot: ChatSnapshot;
  private config: UiConfig;
  private readonly latencyMs: number;
  private readonly autoplay: boolean;

  private playing = false;
  private elapsed = 0;
  private stepIndex = 0;
  private speed: number;
  private tokPerSec: number;
  private dropNext = false;
  private resyncs = 0;
  private batches = 0;
  private stream: Stream | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private idCounter = 0;
  private started = false;

  readonly intentLog: IntentLogEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private playerState: PlayerState;

  constructor(options: ScenarioHostOptions) {
    super(options.storage);
    this.source = options.source;
    this.scenario = options.source.build();
    this.snapshot = this.scenario.initial;
    this.config = options.config ?? DEFAULT_UI_CONFIG;
    this.latencyMs = options.latencyMs ?? 80;
    this.autoplay = options.autoplay ?? true;
    this.speed = options.speed ?? 1;
    this.tokPerSec = options.tokPerSec ?? 40;
    if (options.startAt !== undefined) this.seekSilently(options.startAt);
    this.resetStream();
    this.playerState = this.computeState();
    this.onPost((message) => this.receive(message));
  }

  // --- clock and state for the harness UI ----------------------------------------------------

  /** The platform clock: the fixtures' timeline. */
  now = (): number => T0 + this.elapsed;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getPlayerState = (): PlayerState => this.playerState;

  private notify(): void {
    this.playerState = this.computeState();
    for (const listener of [...this.listeners]) listener();
  }

  private computeState(): PlayerState {
    const steps = this.scenario.steps;
    return {
      sourceId: this.source.id,
      playing: this.playing,
      elapsed: this.elapsed,
      duration: steps.length > 0 ? (steps[steps.length - 1]?.at ?? 0) : 0,
      stepIndex: this.stepIndex,
      stepCount: steps.length,
      seq: this.snapshot.seq,
      speed: this.speed,
      tokPerSec: this.tokPerSec,
      dropNext: this.dropNext,
      resyncs: this.resyncs,
      batches: this.batches,
    };
  }

  // --- controls ----------------------------------------------------------------------------

  play(): void {
    if (this.playing) return;
    this.playing = true;
    this.lastTick = performance.now();
    this.ticker ??= setInterval(() => this.tick(), TICK_MS);
    this.notify();
  }

  pause(): void {
    this.playing = false;
    this.notify();
  }

  /** Sends the next step now (and jumps the clock to it). */
  step(): void {
    const next = this.scenario.steps[this.stepIndex];
    if (!next) return;
    this.elapsed = Math.max(this.elapsed, next.at);
    this.stepIndex++;
    this.sendDeltas(next.deltas);
    this.notify();
  }

  /** Back to the initial snapshot (a fresh snapshot message replaces the webview's state). */
  restart(): void {
    this.scenario = this.source.build();
    this.snapshot = { ...this.scenario.initial, seq: this.snapshot.seq + 1 };
    this.elapsed = 0;
    this.stepIndex = 0;
    this.resetStream();
    this.emit({ type: "snapshot", snapshot: this.snapshot });
    this.notify();
  }

  setSpeed(speed: number): void {
    this.speed = speed;
    this.notify();
  }

  setTokPerSec(tokPerSec: number): void {
    this.tokPerSec = tokPerSec;
    this.notify();
  }

  /** Changes a setting the way VS Code settings would: a `config` message. */
  setConfig(patch: Partial<UiConfig>): void {
    this.config = { ...this.config, ...patch };
    this.emit({ type: "config", config: patch });
  }

  /** Fault injection: the next batch is applied on the host but never delivered, so the webview sees a gap. */
  dropNextBatch(): void {
    this.dropNext = true;
    this.notify();
  }

  /** Fault injection: a delta for a row that does not exist (the webview must ask for a resync). */
  sendBadDelta(): void {
    this.sendDeltas([{ t: "row.patch", id: "no-such-row", patch: { label: "bad" } }]);
  }

  resendSnapshot(): void {
    this.emit({ type: "snapshot", snapshot: this.snapshot });
  }

  /** Sends a host UI action (`focusInput`, `setDraft`, a toast …). */
  sendUiAction(action: UiAction): void {
    this.emit({ type: "ui", action });
  }

  dispose(): void {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
    this.playing = false;
    this.listeners.clear();
  }

  // --- playback ------------------------------------------------------------------------------

  private seekSilently(ms: number): void {
    const steps = this.scenario.steps;
    let snapshot = this.snapshot;
    while (this.stepIndex < steps.length && (steps[this.stepIndex]?.at ?? 0) <= ms) {
      snapshot = applyDeltas(snapshot, steps[this.stepIndex]?.deltas ?? []);
      this.stepIndex++;
    }
    this.snapshot = { ...snapshot, seq: snapshot.seq + this.stepIndex };
    this.elapsed = ms;
  }

  private resetStream(): void {
    const target = this.source.stream;
    this.stream = target ? { rowId: target.rowId, index: 0, remaining: STREAM_TEXT, carry: 0, endless: true } : null;
  }

  private tick(): void {
    if (!this.playing) return;
    const wall = performance.now();
    const dt = Math.min(wall - this.lastTick, 250);
    this.lastTick = wall;
    this.elapsed += dt * this.speed;

    const deltas: UiDelta[] = [];
    const steps = this.scenario.steps;
    while (this.stepIndex < steps.length && (steps[this.stepIndex]?.at ?? 0) <= this.elapsed) {
      deltas.push(...(steps[this.stepIndex]?.deltas ?? []));
      this.stepIndex++;
    }
    deltas.push(...this.streamDeltas(dt));
    if (deltas.length > 0) this.sendDeltas(coalesceDeltas(deltas));
    this.notify();
  }

  private streamDeltas(dtMs: number): UiDelta[] {
    const stream = this.stream;
    if (!stream || this.tokPerSec <= 0) return [];
    stream.carry += (this.tokPerSec * CHARS_PER_TOKEN * dtMs) / 1000;
    let count = Math.floor(stream.carry);
    if (count <= 0) return [];
    // Never split a surrogate pair.
    const code = stream.remaining.charCodeAt(count - 1);
    if (code >= 0xd800 && code <= 0xdbff) count++;
    stream.carry -= count;
    const append = stream.remaining.slice(0, count);
    stream.remaining = stream.remaining.slice(count);
    const out: UiDelta[] = [{ t: "block.text", rowId: stream.rowId, index: stream.index, append }];
    if (stream.remaining.length > 0) {
      if (this.snapshot.run.tokPerSec !== this.tokPerSec) {
        out.push({ t: "set", key: "run", value: { ...this.snapshot.run, tokPerSec: this.tokPerSec } });
      }
      return out;
    }
    out.push(...this.finishTurn(stream.rowId, stream.index));
    if (stream.endless) {
      const n = ++this.idCounter;
      const userId = `s-u-next-${n}`;
      const rowId = `s-a-next-${n}`;
      out.push(
        {
          t: "row.add",
          row: { kind: "user", id: userId, text: "Continue.", sentText: "Continue.", attachments: [], via: "prompt" },
        },
        {
          t: "row.add",
          row: { kind: "assistant", id: rowId, blocks: [{ kind: "text", text: "", done: false }], status: "streaming" },
        },
        {
          t: "set",
          key: "run",
          value: {
            phase: "generating",
            since: this.now(),
            startedAt: this.now(),
            tokPerSec: this.tokPerSec,
            activeRowId: rowId,
          },
        },
      );
      this.stream = { rowId, index: 0, remaining: STREAM_TEXT, carry: 0, endless: true };
    } else {
      this.stream = null;
    }
    return out;
  }

  private finishTurn(rowId: string, index: number): UiDelta[] {
    return [
      { t: "block.patch", rowId, index, patch: { done: true } },
      { t: "row.patch", id: rowId, patch: { status: "stop", perf: { tokPerSec: this.tokPerSec, ttftMs: 900 } } },
      { t: "set", key: "run", value: { phase: "idle", since: this.now(), tokPerSec: this.tokPerSec, ttftMs: 900 } },
    ];
  }

  private sendDeltas(deltas: UiDelta[]): void {
    if (deltas.length === 0) return;
    const from = this.snapshot.seq;
    const applied = applyDeltas(this.snapshot, deltas);
    this.snapshot = { ...applied, seq: from + 1 };
    if (this.dropNext) {
      this.dropNext = false;
      this.notify();
      return;
    }
    this.batches++;
    this.emit({ type: "deltas", sessionKey: this.snapshot.sessionKey, from, to: from + 1, deltas });
  }

  // --- messages from the webview ---------------------------------------------------------------

  private receive(message: WebMsg): void {
    switch (message.type) {
      case "ready":
        setTimeout(() => {
          this.emit({ type: "snapshot", snapshot: this.snapshot });
          if (this.autoplay && !this.started) {
            this.started = true;
            this.play();
          }
        }, 20);
        return;
      case "resync":
        this.resyncs++;
        console.info(`[harness] resync requested (${message.reason}): ${message.detail ?? ""}`);
        setTimeout(() => this.emit({ type: "snapshot", snapshot: this.snapshot }), 50);
        this.notify();
        return;
      case "log":
        console.debug(`[webview ${message.level}] ${message.message}`);
        return;
      case "intent":
        this.handleIntent(message.intent, message.reqId);
        return;
    }
  }

  private nextId(prefix: string): string {
    return `${prefix}-${++this.idCounter}`;
  }

  private handleIntent(intent: Intent, reqId: string | undefined): void {
    const entry: IntentLogEntry = {
      id: this.intentLog.length + 1,
      at: Date.now(),
      intent,
      ...(reqId ? { reqId } : {}),
    };
    this.intentLog.push(entry);
    if (this.intentLog.length > 500) this.intentLog.shift();

    let result: { ok: true; data: unknown } | { ok: false; code: ReplyErrorCode; message: string };
    try {
      result = { ok: true, data: this.perform(intent) };
    } catch (error) {
      result = { ok: false, code: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    if (reqId) {
      setTimeout(() => {
        if (result.ok) {
          entry.reply = { ok: true, data: result.data };
          this.emit({ type: "reply", reqId, ok: true, data: result.data });
        } else {
          entry.reply = { ok: false, code: result.code };
          this.emit({ type: "reply", reqId, ok: false, error: { code: result.code, message: result.message } });
        }
        this.notify();
      }, this.latencyMs);
    }
    this.notify();
  }

  /** Applies the intent's visible effect and returns the reply data (null for intents without data). */
  private perform(intent: Intent): unknown {
    const s = this.snapshot;
    switch (intent.kind) {
      case "send":
        return this.performSend(intent.text, intent.delivery);
      case "abort": {
        const out: UiDelta[] = [
          { t: "set", key: "approvals", value: [] },
          { t: "set", key: "dialogs", value: [] },
          { t: "set", key: "run", value: { phase: "idle", since: this.now() } },
        ];
        const active = s.run.activeRowId;
        if (active && findRowIndex(s.rows, active) !== -1) {
          out.push({ t: "row.patch", id: active, patch: { status: "aborted" } });
        }
        if (this.stream) this.stream = null;
        this.sendDeltas(out);
        return null;
      }
      case "approval.resolve": {
        const target = s.approvals.find((a) => a.id === intent.id);
        if (!target) throw new Error(`no approval ${intent.id}`);
        const resolved = intent.similar ? s.approvals.filter((a) => a.kind === target.kind) : [target];
        const out: UiDelta[] = [
          { t: "set", key: "approvals", value: s.approvals.filter((a) => !resolved.includes(a)) },
        ];
        for (const approval of resolved) {
          const row = s.rows.find((r) => r.kind === "assistant" && findTool(r, approval.toolCallId));
          if (!row) continue;
          const allowed = intent.decision === "allow" || intent.decision === "allowRule";
          out.push({
            t: "tool.patch",
            rowId: row.id,
            toolId: approval.toolCallId,
            patch: allowed
              ? {
                  phase: "done",
                  t0: this.now(),
                  t1: this.now() + 100,
                  result: {
                    body: { inline: [{ t: "text", text: "(harness) applied" }] },
                    isError: false,
                    estTokens: 4,
                  },
                }
              : {
                  phase: "denied",
                  denied: {
                    by: "user",
                    ...(intent.feedback ? { feedback: intent.feedback } : {}),
                    reason: `The user rejected this tool call.${intent.feedback ? ` User feedback: ${intent.feedback}` : ""}`,
                  },
                },
            clear: ["approvalId"],
          });
        }
        if (intent.decision === "denyAndStop")
          out.push({ t: "set", key: "run", value: { phase: "idle", since: this.now() } });
        this.sendDeltas(out);
        return null;
      }
      case "dialog.value":
      case "dialog.confirm":
      case "dialog.cancel":
        this.sendDeltas([{ t: "set", key: "dialogs", value: s.dialogs.filter((d) => d.id !== intent.id) }]);
        return null;
      case "mode.set":
        this.sendDeltas([
          { t: "set", key: "mode", value: intent.mode },
          {
            t: "row.add",
            row: {
              kind: "notice",
              id: this.nextId("n"),
              level: "info",
              code: "modeChanged",
              params: { mode: intent.mode },
            },
          },
        ]);
        return null;
      case "model.list":
        return {
          models: MODEL_OPTIONS.map((m) => ({
            ...m,
            current: m.provider === s.model?.provider && m.id === s.model?.id,
          })),
        };
      case "model.set": {
        const option = MODEL_OPTIONS.find((m) => m.provider === intent.provider && m.id === intent.id);
        if (!option || !s.model) return null;
        const { current: _current, ...ref } = option;
        this.sendDeltas([{ t: "set", key: "model", value: { ...s.model, ...ref } }]);
        return null;
      }
      case "thinking.set":
        if (s.model) this.sendDeltas([{ t: "set", key: "model", value: { ...s.model, thinking: intent.level } }]);
        return null;
      case "plan.resolve": {
        const out: UiDelta[] = [{ t: "unset", key: "plan" }];
        if (intent.action === "execute") out.push({ t: "set", key: "mode", value: "ask" });
        if (intent.action === "executeAcceptEdits") out.push({ t: "set", key: "mode", value: "acceptEdits" });
        this.sendDeltas(out);
        return null;
      }
      case "rows.loadBefore": {
        const next = this.scenario.steps[this.stepIndex];
        const prepend = next?.deltas.find((d) => d.t === "rows.prepend");
        if (!next || !prepend || prepend.t !== "rows.prepend") return { loaded: 0 };
        this.stepIndex++;
        this.sendDeltas(next.deltas);
        return { loaded: prepend.rows.length };
      }
      case "body.get":
        return { blocks: sampleBody(intent.key, this.deferredBytes(intent.key)) };
      case "image.get": {
        const ref = this.findImage(intent.id);
        return samplePng(ref?.name ?? intent.id, ref?.width, ref?.height);
      }
      case "mention.search":
        return { items: mentionItems(intent.query, intent.limit) };
      case "attach.add": {
        const id = this.nextId("tray");
        const path = intent.path ?? intent.source;
        this.sendDeltas([
          {
            t: "set",
            key: "tray",
            value: [
              ...s.tray,
              {
                id,
                kind: intent.source,
                label: path.split("/").pop() ?? path,
                detail: path,
                ...(intent.path ? { path: intent.path } : {}),
                estTokens: 120,
                state: "on",
                origin: "user",
                inline: intent.source !== "file" && intent.source !== "folder",
              },
            ],
          },
        ]);
        return { id };
      }
      case "attach.addImage": {
        const id = this.nextId("tray");
        const image: ImageRef = {
          id: `img:${id}`,
          mime: intent.mime,
          bytes: Math.round((intent.dataBase64.length * 3) / 4),
          ...(intent.name ? { name: intent.name } : {}),
        };
        this.sendDeltas([
          {
            t: "set",
            key: "tray",
            value: [
              ...s.tray,
              { id, kind: "image", label: intent.name ?? "image", image, state: "on", origin: "user", inline: true },
            ],
          },
        ]);
        return { id };
      }
      case "attach.set":
        this.sendDeltas([
          { t: "set", key: "tray", value: s.tray.map((c) => (c.id === intent.id ? { ...c, state: intent.state } : c)) },
        ]);
        return null;
      case "attach.remove":
        this.sendDeltas([{ t: "set", key: "tray", value: s.tray.filter((c) => c.id !== intent.id) }]);
        return null;
      case "queue.edit":
      case "queue.remove": {
        const edit = (items: typeof s.queue.steering) =>
          intent.kind === "queue.remove"
            ? items.filter((q) => q.id !== intent.id)
            : items.map((q) => (q.id === intent.id ? { ...q, text: intent.text } : q));
        this.sendDeltas([
          { t: "set", key: "queue", value: { steering: edit(s.queue.steering), followUp: edit(s.queue.followUp) } },
        ]);
        return null;
      }
      case "onboarding.action":
        if (intent.action === "dismiss") this.sendDeltas([{ t: "unset", key: "onboarding" }]);
        return null;
      case "process.restart":
        this.sendDeltas([
          { t: "set", key: "link", value: { state: "ready", piVersion: s.link.piVersion ?? "1.0.2" } },
          { t: "unset", key: "onboarding" },
        ]);
        return null;
      case "pref.set":
        if (
          intent.key === "density" &&
          (intent.value === "focus" || intent.value === "standard" || intent.value === "verbose")
        ) {
          this.setConfig({ density: intent.value });
        }
        if (
          intent.key === "thinking" &&
          (intent.value === "collapsed" || intent.value === "preview" || intent.value === "expanded")
        ) {
          this.setConfig({ thinking: intent.value });
        }
        return null;
      case "autoCompact.set":
        if (s.context)
          this.sendDeltas([{ t: "set", key: "context", value: { ...s.context, autoCompact: intent.enabled } }]);
        return null;
      case "retry.abort":
        this.sendDeltas([{ t: "set", key: "run", value: { phase: "idle", since: this.now() } }]);
        return null;
      case "bash": {
        const body: ResultBlock[] = [{ t: "text", text: `(harness) not executed: ${intent.command}\n` }];
        this.sendDeltas([
          {
            t: "row.add",
            row: {
              kind: "userBash",
              id: this.nextId("b"),
              command: intent.command,
              body: { inline: body },
              excluded: intent.excludeFromContext,
              running: false,
              exitCode: 0,
            },
          },
        ]);
        return null;
      }
      case "rewind":
        return { restoredFiles: 1, conflicts: [], cancelled: false };
      case "fork":
      case "tree.navigate":
      case "branch.switch":
        return { cancelled: false };
      default:
        return null;
    }
  }

  private performSend(text: string, delivery: "auto" | "steer" | "followUp"): unknown {
    const s = this.snapshot;
    const running = s.run.phase !== "idle";
    const mode = delivery === "auto" ? (running ? this.config.enterWhileStreaming : "prompt") : delivery;
    if (running && mode !== "prompt") {
      const item = { id: this.nextId("q"), text, images: [] };
      const queue =
        mode === "steer"
          ? { steering: [...s.queue.steering, item], followUp: s.queue.followUp }
          : { steering: s.queue.steering, followUp: [...s.queue.followUp, item] };
      this.sendDeltas([{ t: "set", key: "queue", value: queue }]);
      return { disposition: "queued" };
    }
    const sent = s.tray.filter((chip) => chip.state === "on");
    const user: UserRowVM = {
      kind: "user",
      id: this.nextId("hu"),
      text,
      sentText: text,
      attachments: sent,
      via: "prompt",
      ts: this.now(),
    };
    const answerId = this.nextId("ha");
    const answer: AssistantRowVM = {
      kind: "assistant",
      id: answerId,
      blocks: [{ kind: "text", text: "", done: false }],
      status: "streaming",
      ts: this.now(),
    };
    this.sendDeltas([
      { t: "row.add", row: user },
      { t: "set", key: "tray", value: s.tray.filter((chip) => chip.state !== "on") },
      { t: "row.add", row: answer },
      {
        t: "set",
        key: "run",
        value: {
          phase: "generating",
          since: this.now(),
          startedAt: this.now(),
          ttftMs: 900,
          tokPerSec: this.tokPerSec,
          activeRowId: answerId,
        },
      },
    ]);
    this.stream = {
      rowId: answerId,
      index: 0,
      remaining: `(harness) A canned answer, streamed at the tok/s slider's rate.\n\nYou wrote: ${text}\n\n${STREAM_TEXT.slice(0, 600)}`,
      carry: 0,
      endless: false,
    };
    this.play();
    return { disposition: "started" };
  }

  private deferredBytes(key: string): number {
    const json = JSON.stringify(this.snapshot.rows);
    const at = json.indexOf(`"key":"${key}"`);
    if (at === -1) return 4096;
    const match = /"bytes":(\d+)/.exec(json.slice(at, at + 80));
    return match?.[1] ? Math.min(Number(match[1]), 256 * 1024) : 4096;
  }

  private findImage(id: string): ImageRef | undefined {
    const json = JSON.stringify(this.snapshot);
    const at = json.indexOf(`"id":"${id}"`);
    if (at === -1) return undefined;
    const start = json.lastIndexOf("{", at);
    const end = json.indexOf("}", at);
    try {
      return JSON.parse(json.slice(start, end + 1)) as ImageRef;
    } catch {
      return undefined;
    }
  }
}
