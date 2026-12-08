// Pure helpers for the mode picker (design §8.1).

import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol/common";

/**
 * The mode Shift+Tab moves to: the next selectable mode in the fixed order ask → acceptEdits → auto → plan.
 * `auto` takes part only after the user confirmed it once (an accidental Shift+Tab never turns approvals off).
 * Returns null when there is nothing else to switch to.
 */
export function nextMode(
  current: PermissionMode,
  available: readonly PermissionMode[],
  autoConfirmed: boolean,
): PermissionMode | null {
  const order = PERMISSION_MODES.filter((mode) => available.includes(mode) && (mode !== "auto" || autoConfirmed));
  if (order.length === 0) return null;
  const index = order.indexOf(current);
  const next = order[(index + 1) % order.length] ?? null;
  return next === current ? null : next;
}

/** Whether choosing `mode` needs the one-time Auto confirmation first. */
export function needsAutoConfirmation(mode: PermissionMode, autoConfirmed: boolean): boolean {
  return mode === "auto" && !autoConfirmed;
}

/** From the most restrictive to the least: what each mode lets run without asking only grows along this list. */
const STRICTNESS: readonly PermissionMode[] = ["plan", "ask", "acceptEdits", "auto"];

/** True when `next` lets more run without asking than `previous` (announced assertively). */
export function isLooser(next: PermissionMode, previous: PermissionMode): boolean {
  return STRICTNESS.indexOf(next) > STRICTNESS.indexOf(previous);
}
