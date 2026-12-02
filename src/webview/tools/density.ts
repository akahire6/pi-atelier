// Density rules for tool cards (design §7.2). Pure functions, shared by ToolCard, ToolGroup and lane 5.
//
//   focus    — a turn's tools collapse into one line ("7 tool calls · ≈5.2K tok") that expands in place.
//              Edits, errors and pending approvals stay visible (`isPinnedInFocus`).
//   standard — one header line per tool. Open by default: edit / write diffs, failed tools, the tail of a running
//              command, and calls waiting for approval.
//   verbose  — everything expanded.
//
// A manual expand / collapse (`useExpanded`) overrides these defaults for that card.

import type { Density } from "@shared/protocol/messages";
import type { ToolCallVM } from "@shared/protocol/viewmodel";

export function isEditKind(call: ToolCallVM): boolean {
  return call.kind === "edit" || call.kind === "write";
}

export function isFailed(call: ToolCallVM): boolean {
  return call.phase === "error" || call.result?.isError === true;
}

/** The call, or one of its nested calls, is waiting for the user. */
export function needsApproval(call: ToolCallVM): boolean {
  return call.phase === "approval" || (call.children ?? []).some(needsApproval);
}

function childFailed(call: ToolCallVM): boolean {
  return (call.children ?? []).some((child) => isFailed(child) || childFailed(child));
}

/** Calls that stay visible when the focus density folds a turn's tools into one line. */
export function isPinnedInFocus(call: ToolCallVM): boolean {
  return isEditKind(call) || isFailed(call) || needsApproval(call) || childFailed(call);
}

/** Whether a card is open by default at a density (before the user's manual override). */
export function defaultOpen(call: ToolCallVM, density: Density): boolean {
  if (density === "verbose") return true;
  if (density === "focus" && !isPinnedInFocus(call)) return false;
  if (isFailed(call) || needsApproval(call) || childFailed(call)) return true;
  if (isEditKind(call)) return call.phase !== "denied" && call.phase !== "aborted";
  if (call.kind === "bash" && call.phase === "running") return true;
  return false;
}

export interface ToolSummary {
  count: number;
  /** Sum of `result.estTokens` over the calls that have a result. */
  estTokens: number;
  running: number;
  failed: number;
  waiting: number;
}

export function summarizeCalls(calls: readonly ToolCallVM[]): ToolSummary {
  const summary: ToolSummary = { count: calls.length, estTokens: 0, running: 0, failed: 0, waiting: 0 };
  for (const call of calls) {
    summary.estTokens += call.result?.estTokens ?? 0;
    if (call.phase === "running" || call.phase === "args" || call.phase === "pending") summary.running++;
    if (isFailed(call)) summary.failed++;
    if (needsApproval(call)) summary.waiting++;
  }
  return summary;
}
