// Pure transcript structure: rows grouped into turns, density rules for rows, and the tool calls of a turn for the
// focus density's one-line group (design §7.2). No React, no DOM.
//
// A turn starts at a user row and holds everything up to the next one. Turns are the unit of `content-visibility`
// and of the sticky prompt (the user row sticks to the top while its answer scrolls by), as measured in spike (a).

import type { Density } from "@shared/protocol/messages";
import type { RowVM } from "@shared/protocol/viewmodel";
import type { ToolRef } from "../tools";

export interface Turn {
  /** Id of the first row: stable while the turn grows, so it can key the turn. */
  key: string;
  rows: RowVM[];
}

/** Rows hidden at a density. Only custom messages with `display: false`, and only outside `verbose`. */
export function isRowShown(row: RowVM, density: Density): boolean {
  return !(row.kind === "custom" && !row.display && density !== "verbose");
}

export function groupTurns(rows: readonly RowVM[], density: Density): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  for (const row of rows) {
    if (!isRowShown(row, density)) continue;
    if (!current || row.kind === "user") {
      current = { key: row.id, rows: [] };
      turns.push(current);
    }
    current.rows.push(row);
  }
  return turns;
}

/**
 * The tool calls of a turn, in transcript order. In the focus density they render as one `ToolGroup` (lane 6) in
 * place of the first call, which folds them into "N tool calls · ≈X tok" and keeps edits, errors and approvals
 * visible.
 */
export function toolRefsOf(rows: readonly RowVM[]): ToolRef[] {
  const out: ToolRef[] = [];
  for (const row of rows) {
    if (row.kind !== "assistant") continue;
    for (const block of row.blocks) if (block.kind === "tool") out.push({ call: block.call, rowId: row.id });
  }
  return out;
}

export function sameToolRefs(a: readonly ToolRef[], b: readonly ToolRef[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i]?.call !== b[i]?.call || a[i]?.rowId !== b[i]?.rowId) return false;
  return true;
}

/** True when both lists hold the same row objects in the same order. */
export function sameRows(a: readonly RowVM[], b: readonly RowVM[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Who wrote a row, for the article's accessible name. */
export type Author = "user" | "assistant" | "shell" | "system";

export function authorOf(row: RowVM): Author {
  switch (row.kind) {
    case "user":
      return "user";
    case "assistant":
      return "assistant";
    case "userBash":
      return "shell";
    default:
      return "system";
  }
}

/** True when the rows after `previous` end with a newly added user row: sending a message re-engages following. */
export function userRowAppended(previous: readonly RowVM[], next: readonly RowVM[]): boolean {
  if (next.length <= previous.length) return false;
  const known = new Set(previous.map((row) => row.id));
  for (let i = next.length - 1; i >= 0 && i >= next.length - 4; i--) {
    const row = next[i];
    if (row && !known.has(row.id) && row.kind === "user") return true;
  }
  return false;
}

/** True when `next` gained rows in front of `previous`'s first row (a `rows.prepend`). */
export function rowsPrepended(previous: readonly RowVM[], next: readonly RowVM[]): boolean {
  const first = previous[0];
  if (!first || next[0]?.id === first.id) return false;
  return next.some((row) => row.id === first.id);
}
