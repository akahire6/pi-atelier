// `RunVM`: what the agent is doing right now, and the local-LLM indicators (time to first token, tokens per
// second, stall hint). Fed by the transcript and the session; emits `set run` deltas only when something
// visible changed.

import { estimateTokens } from "@shared/budget";
import type { UiDelta } from "@shared/protocol/delta";
import type { PerfVM, RetryVM, RowId, RunPhase, RunVM } from "@shared/protocol/viewmodel";
import type { Clock, TimerHandle } from "./clock";

/** No bytes for this long while the model should be producing some: show the stall hint. */
export const STALL_AFTER_MS = 30_000;
/** Live tokens-per-second updates are throttled to this interval. */
const RATE_INTERVAL_MS = 1_000;

const STREAMING_PHASES: ReadonlySet<RunPhase> = new Set(["connecting", "promptEval", "thinking", "generating"]);

export class RunTracker {
  private base: RunPhase = "idle";
  private since: number;
  private startedAt: number | undefined;
  private ttftMs: number | undefined;
  private tokPerSec: number | undefined;
  private perfEstimated: boolean | undefined;
  private activeRowId: RowId | undefined;
  private retry: RetryVM | undefined;
  private stalledSince: number | undefined;
  private waiting = 0;

  // Current model response.
  private requestAt: number | undefined;
  private firstTokenAt: number | undefined;
  private estTokens = 0;
  private usageOutput = 0;
  private lastRateAt = 0;

  private lastActivity: number;
  private stallTimer: TimerHandle | undefined;
  private last: string;

  constructor(
    private readonly clock: Clock,
    private readonly emit: (deltas: UiDelta[]) => void,
  ) {
    this.since = clock.now();
    this.lastActivity = this.since;
    this.last = JSON.stringify(this.vm());
  }

  get phase(): RunPhase {
    return this.effective();
  }

  get isIdle(): boolean {
    return this.base === "idle";
  }

  /** Initial value for a snapshot built from scratch. */
  vm(): RunVM {
    const run: RunVM = { phase: this.effective(), since: this.since };
    if (this.startedAt !== undefined) run.startedAt = this.startedAt;
    if (this.ttftMs !== undefined) run.ttftMs = this.ttftMs;
    if (this.tokPerSec !== undefined) run.tokPerSec = this.tokPerSec;
    if (this.perfEstimated) run.perfEstimated = true;
    if (this.activeRowId !== undefined) run.activeRowId = this.activeRowId;
    if (this.retry !== undefined) run.retry = this.retry;
    if (this.stalledSince !== undefined) run.stalledSince = this.stalledSince;
    return run;
  }

  // --- lifecycle ----------------------------------------------------------------------------

  /** A run began (prompt accepted, `agent_start`, a manual compaction, a user bash command). */
  begin(phase: RunPhase = "connecting"): void {
    const now = this.clock.now();
    if (this.base === "idle") this.startedAt = now;
    this.setBase(phase);
    this.commit();
  }

  /** One model request: `turn_start`. */
  turnStart(): void {
    this.requestAt = this.clock.now();
    this.firstTokenAt = undefined;
    this.estTokens = 0;
    this.usageOutput = 0;
    this.retry = undefined;
    this.setBase("connecting");
    this.commit();
  }

  /** The server answered (`message_start` of an assistant message). */
  assistantStart(rowId: RowId): void {
    this.activeRowId = rowId;
    this.requestAt ??= this.clock.now();
    this.setBase("promptEval");
    this.commit();
  }

  /** Streamed content. `usageOutput` is the provider's running output count, when it reports one. */
  token(kind: "thinking" | "generating", delta: string, usageOutput?: number): void {
    const now = this.clock.now();
    if (this.firstTokenAt === undefined) {
      this.firstTokenAt = now;
      if (this.requestAt !== undefined) this.ttftMs = now - this.requestAt;
    }
    this.estTokens += estimateTokens(delta);
    if (usageOutput !== undefined && usageOutput > 0) this.usageOutput = usageOutput;
    this.setBase(kind);
    if (now - this.lastRateAt >= RATE_INTERVAL_MS) {
      this.lastRateAt = now;
      this.updateRate(now);
    }
    this.commit();
  }

  /** The assistant message ended. Returns its performance figures for the row footer. */
  assistantEnd(outputTokens: number | undefined): PerfVM {
    const now = this.clock.now();
    const perf: PerfVM = {};
    if (this.requestAt !== undefined) perf.durationMs = now - this.requestAt;
    if (this.firstTokenAt !== undefined && this.requestAt !== undefined)
      perf.ttftMs = this.firstTokenAt - this.requestAt;
    if (outputTokens !== undefined && outputTokens > 0) this.usageOutput = outputTokens;
    const rate = this.rate(now);
    if (rate) {
      perf.tokPerSec = rate.value;
      if (rate.estimated) perf.estimated = true;
      this.tokPerSec = rate.value;
      this.perfEstimated = rate.estimated;
    }
    this.requestAt = undefined;
    this.commit();
    return perf;
  }

  toolStart(): void {
    this.setBase("tool");
    this.commit();
  }

  compactionStart(): void {
    if (this.base === "idle") this.startedAt = this.clock.now();
    this.setBase("compacting");
    this.commit();
  }

  /** Compaction finished. `agentActive` tells whether a run continues afterwards. */
  compactionEnd(agentActive: boolean): void {
    if (agentActive) this.setBase("connecting");
    else this.toIdle();
    this.commit();
  }

  retryWait(retry: RetryVM): void {
    this.retry = retry;
    this.setBase("retryWait");
    this.commit();
  }

  retryDone(): void {
    if (this.retry === undefined) return;
    this.retry = undefined;
    if (this.base === "retryWait") this.setBase("connecting");
    this.commit();
  }

  /** Approvals or extension dialogs waiting for the user. */
  setWaiting(count: number): void {
    this.waiting = count;
    this.commit();
  }

  /** `agent_settled`, or the end of work that was not an agent run. */
  settle(): void {
    this.toIdle();
    this.commit();
  }

  /** Any record from Pi: clears the stall hint and restarts its timer. */
  activity(): void {
    this.lastActivity = this.clock.now();
    if (this.stalledSince !== undefined) {
      this.stalledSince = undefined;
      this.commit();
    }
    this.armStall();
  }

  dispose(): void {
    if (this.stallTimer !== undefined) this.clock.clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
  }

  // --- internals ----------------------------------------------------------------------------

  private toIdle(): void {
    this.setBase("idle");
    this.startedAt = undefined;
    this.activeRowId = undefined;
    this.retry = undefined;
    this.stalledSince = undefined;
    this.requestAt = undefined;
    this.firstTokenAt = undefined;
  }

  private setBase(phase: RunPhase): void {
    const before = this.effective();
    this.base = phase;
    if (this.effective() !== before) this.since = this.clock.now();
    if (!STREAMING_PHASES.has(phase)) this.stalledSince = undefined;
  }

  private effective(): RunPhase {
    return this.waiting > 0 ? "awaitingApproval" : this.base;
  }

  private updateRate(now: number): void {
    const rate = this.rate(now);
    if (!rate) return;
    this.tokPerSec = rate.value;
    this.perfEstimated = rate.estimated;
  }

  private rate(now: number): { value: number; estimated: boolean } | undefined {
    if (this.firstTokenAt === undefined) return undefined;
    const seconds = (now - this.firstTokenAt) / 1000;
    if (seconds < 0.25) return undefined;
    const fromUsage = this.usageOutput > 0;
    const tokens = fromUsage ? this.usageOutput : this.estTokens;
    if (tokens <= 0) return undefined;
    return { value: Math.round((tokens / seconds) * 10) / 10, estimated: !fromUsage };
  }

  private armStall(): void {
    if (this.stallTimer !== undefined) this.clock.clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
    if (!STREAMING_PHASES.has(this.base) || this.waiting > 0) return;
    this.stallTimer = this.clock.setTimeout(() => {
      this.stallTimer = undefined;
      if (!STREAMING_PHASES.has(this.base) || this.waiting > 0) return;
      this.stalledSince = this.lastActivity;
      this.commit();
    }, STALL_AFTER_MS);
  }

  private commit(): void {
    const run = this.vm();
    const json = JSON.stringify(run);
    if (json === this.last) return;
    this.last = json;
    this.emit([{ t: "set", key: "run", value: run }]);
  }
}
