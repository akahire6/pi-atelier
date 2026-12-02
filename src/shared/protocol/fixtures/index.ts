// Entry point for the view-model fixtures.
//
//   import { SCENARIOS, getScenario, scenarioBatches, runScenario } from "@shared/protocol/fixtures";
//
// The browser harness replays `scenarioBatches(...)` on a timer through its mock host; the state gallery
// renders `runScenario(...)` or `snapshotAt(...)`; reducer tests apply the steps directly.

import { applyDeltas, type DeltaBatch, type DeltaReporter } from "@shared/protocol/delta";
import { buildScenarios, type Scenario } from "@shared/protocol/fixtures/scenarios";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";

export * from "@shared/protocol/fixtures/builders";
export { buildScenarios, longTranscript, type Scenario, type ScenarioStep } from "@shared/protocol/fixtures/scenarios";

/** All scenarios, built once. Treat the data as read-only. */
export const SCENARIOS: readonly Scenario[] = buildScenarios();

export function getScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((scenario) => scenario.id === id);
}

/** The snapshot after every step has been applied. */
export function runScenario(scenario: Scenario, report?: DeltaReporter): ChatSnapshot {
  return snapshotAt(scenario, Number.POSITIVE_INFINITY, report);
}

/** The snapshot after every step scheduled at or before `ms` has been applied. */
export function snapshotAt(scenario: Scenario, ms: number, report?: DeltaReporter): ChatSnapshot {
  let snapshot = scenario.initial;
  for (const step of scenario.steps) {
    if (step.at > ms) break;
    snapshot = applyDeltas(snapshot, step.deltas, report);
  }
  return snapshot;
}

export interface TimedBatch {
  /** Milliseconds after the scenario starts. */
  at: number;
  batch: DeltaBatch;
}

/** The scenario's steps as sequenced batches, the way a host would send them: one revision per step. */
export function scenarioBatches(scenario: Scenario): TimedBatch[] {
  let seq = scenario.initial.seq;
  return scenario.steps.map((step) => {
    const batch: DeltaBatch = { from: seq, to: seq + 1, deltas: step.deltas };
    seq += 1;
    return { at: step.at, batch };
  });
}
