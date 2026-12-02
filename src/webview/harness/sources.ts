// What the harness can play: every fixture scenario, plus synthetic load generators built on the fixtures'
// `longTranscript` (a streaming answer at the tok/s slider's rate over 0, 500 or 2000 mounted rows).

import {
  assistantRow,
  longTranscript,
  readySnapshot,
  SCENARIOS,
  type Scenario,
  T0,
  textBlock,
  userRow,
} from "@shared/protocol/fixtures";
import type { ChatSnapshot, RowVM } from "@shared/protocol/viewmodel";

export interface HarnessSource {
  id: string;
  title: string;
  description: string;
  /** Builds fresh data (scenarios are read-only; the mock host mutates its own copy by applying deltas). */
  build(): Scenario;
  /** Set for synthetic sources: the host streams into `rowId` block 0 at the tok/s rate, forever. */
  stream?: { rowId: string };
}

function syntheticSource(rowsWanted: number): HarnessSource {
  const id = rowsWanted === 0 ? "synthetic-stream" : `synthetic-stream-${rowsWanted}`;
  return {
    id,
    title: rowsWanted === 0 ? "Synthetic: endless stream" : `Synthetic: stream over ${rowsWanted} rows`,
    description:
      "Streams a long Markdown answer at the tok/s slider's rate, flushed every 40 ms as one coalesced batch, the way the host does. Use it for the flush and keystroke budgets (§21).",
    stream: { rowId: "s-a1" },
    build(): Scenario {
      const history: RowVM[] = rowsWanted > 0 ? longTranscript(Math.ceil(rowsWanted / 2)).slice(-rowsWanted) : [];
      const initial: ChatSnapshot = readySnapshot(id, {
        rows: [
          ...history,
          userRow("s-u1", "Explain the token refresh flow in detail.", { ts: T0 }),
          assistantRow("s-a1", [textBlock("", false)], { status: "streaming", ts: T0 }),
        ],
        run: { phase: "generating", since: T0, startedAt: T0, ttftMs: 900, tokPerSec: 40, activeRowId: "s-a1" },
        context: { tokens: 18_400, window: 32_768, percent: 56, autoCompact: true },
      });
      return { id, title: this.title, description: this.description, initial, steps: [] };
    },
  };
}

export const SOURCES: readonly HarnessSource[] = [
  ...SCENARIOS.map(
    (scenario): HarnessSource => ({
      id: scenario.id,
      title: scenario.title,
      description: scenario.description,
      // Rebuild through structuredClone so restarting never shares objects with the gallery or other hosts.
      build: () => structuredClone(scenario),
    }),
  ),
  syntheticSource(0),
  syntheticSource(500),
  syntheticSource(2000),
];

export function getSource(id: string): HarnessSource {
  return SOURCES.find((source) => source.id === id) ?? (SOURCES[0] as HarnessSource);
}
