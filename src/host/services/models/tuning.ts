// Small-context compaction tuning (docs/design/services.md §3.6): `compaction.modelOverrides` in Pi's
// settings.json, offered as a proposal the user accepts or not.
//
// Public API
//   effectiveCompaction(settings, key)         reserve / keepRecent Pi would use for a model right now
//   tuningFor(model, settings)                 CompactionTuning when worth offering, else undefined
//   tuningCandidates(models, settings)         the same for every configured model
//   proposeCompactionOverride(input)           settings.json proposal (written under Pi's lock)
//   proposeRemoveCompactionOverride(input)
//
// Rule: offer an override only when `shouldProposeCompactionOverride(W)` (W < 56384), the model has no
// override yet, and the settings in effect would keep more recent tokens than half of what is left after the
// reserve (so compaction would fire again right after it ran). Values come from `compactionBudget(W)`.
// "session-only" scope writes nothing (see the report: Pi's `ctx.compact()` cannot change keepRecentTokens).
// No `vscode` import.

import {
  type CompactionBudget,
  compactionBudget,
  PI_DEFAULT_KEEP_RECENT_TOKENS,
  PI_DEFAULT_RESERVE_TOKENS,
  shouldProposeCompactionOverride,
} from "@shared/budget";
import type { CompactionTuning, ConfiguredModel, ModelKey } from "@shared/models";
import type { ConfigFileSnapshot } from "../config/apply";
import { applyJsonEdits, buildProposal, parseConfigText } from "../config/jsoncEdit";
import type { ProposalOutcome } from "./generate";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export interface EffectiveCompaction {
  reserveTokens: number;
  keepRecentTokens: number;
  /** A `compaction.modelOverrides` entry exists for this model. */
  overridden: boolean;
}

/** Each value falls back independently: model override → ordinary setting → Pi's default (settings.md). */
export function effectiveCompaction(settings: Record<string, unknown>, key: ModelKey): EffectiveCompaction {
  const compaction = isRecord(settings.compaction) ? settings.compaction : {};
  const overrides = isRecord(compaction.modelOverrides) ? compaction.modelOverrides : {};
  const override = isRecord(overrides[key]) ? overrides[key] : undefined;
  return {
    reserveTokens:
      tokenValue(override?.reserveTokens) ?? tokenValue(compaction.reserveTokens) ?? PI_DEFAULT_RESERVE_TOKENS,
    keepRecentTokens:
      tokenValue(override?.keepRecentTokens) ??
      tokenValue(compaction.keepRecentTokens) ??
      PI_DEFAULT_KEEP_RECENT_TOKENS,
    overridden: override !== undefined,
  };
}

/** True when the settings in effect make compaction fire again right after it ran. */
function misbehaves(contextWindow: number, current: EffectiveCompaction): boolean {
  return current.keepRecentTokens > 0.5 * (contextWindow - current.reserveTokens);
}

export function tuningFor(
  model: { key: ModelKey; contextWindow?: number },
  settings: Record<string, unknown>,
): CompactionTuning | undefined {
  const w = model.contextWindow;
  // Undeclared: Pi assumes 128000, which needs no tuning.
  if (w === undefined || !shouldProposeCompactionOverride(w)) return undefined;
  const current = effectiveCompaction(settings, model.key);
  if (current.overridden || !misbehaves(w, current)) return undefined;
  const proposed: CompactionBudget = compactionBudget(w);
  return {
    modelKey: model.key,
    contextWindow: w,
    current: { reserveTokens: current.reserveTokens, keepRecentTokens: current.keepRecentTokens },
    proposed: { reserveTokens: proposed.reserve, keepRecentTokens: proposed.keepRecent },
  };
}

export function tuningCandidates(
  models: readonly Pick<ConfiguredModel, "key" | "contextWindow">[],
  settings: Record<string, unknown>,
): CompactionTuning[] {
  return models.flatMap((model) => {
    const tuning = tuningFor(
      model.contextWindow === undefined ? { key: model.key } : { key: model.key, contextWindow: model.contextWindow },
      settings,
    );
    return tuning ? [tuning] : [];
  });
}

function settingsProposal(
  file: ConfigFileSnapshot,
  key: ModelKey,
  value: unknown,
  kind: "set-compaction-override" | "remove-compaction-override",
  now: number | undefined,
): ProposalOutcome {
  const parsed = parseConfigText(file.text, "json");
  if (!parsed.ok) return { ok: false, code: "parse-error", message: parsed.error.message, parseError: parsed.error };
  let after: string;
  try {
    after = applyJsonEdits(file.text, [{ path: ["compaction", "modelOverrides", key], value }], "json");
  } catch (error) {
    return { ok: false, code: "invalid-input", message: error instanceof Error ? error.message : String(error) };
  }
  if (after === file.text) return { ok: false, code: "no-change" };
  return {
    ok: true,
    proposal: buildProposal({
      target: { kind: "settings.json", path: file.path, scope: "user", exists: file.exists },
      kind,
      before: file.text,
      after,
      summary: [
        {
          code: kind === "set-compaction-override" ? "compaction-override-set" : "compaction-override-removed",
          params: { modelKey: key },
        },
      ],
      // Pi's SettingsManager re-reads settings.json on reload; a running session picks it up there.
      followUp: ["reload-session"],
      baseHash: file.hash,
      ...(now !== undefined ? { now } : {}),
    }),
  };
}

/** `compaction.modelOverrides["provider/id"] = { reserveTokens, keepRecentTokens }` from compactionBudget(W). */
export function proposeCompactionOverride(input: {
  settingsFile: ConfigFileSnapshot;
  modelKey: ModelKey;
  contextWindow: number;
  now?: number;
}): ProposalOutcome {
  if (!(input.contextWindow > 0)) return { ok: false, code: "invalid-input", message: "unknown context window" };
  const budget = compactionBudget(input.contextWindow);
  return settingsProposal(
    input.settingsFile,
    input.modelKey,
    { reserveTokens: budget.reserve, keepRecentTokens: budget.keepRecent },
    "set-compaction-override",
    input.now,
  );
}

export function proposeRemoveCompactionOverride(input: {
  settingsFile: ConfigFileSnapshot;
  modelKey: ModelKey;
  now?: number;
}): ProposalOutcome {
  return settingsProposal(input.settingsFile, input.modelKey, undefined, "remove-compaction-override", input.now);
}
