// Token budgets for small-context local models. Pure functions only.
// The numbers here are the single source of truth for the model tuning proposals, the guard
// extension (tool output truncation) and the web tools (search / fetch output size).
// See docs/design/services.md, "Small-context tuning".

/** Pi's built-in `compaction.reserveTokens` default. */
export const PI_DEFAULT_RESERVE_TOKENS = 16_384;
/** Pi's built-in `compaction.keepRecentTokens` default. */
export const PI_DEFAULT_KEEP_RECENT_TOKENS = 20_000;
/** Pi's default `maxTokens` for a model that does not declare one. */
export const PI_DEFAULT_MAX_TOKENS = 16_384;
/** Pi's default `contextWindow` for a model that does not declare one. */
export const PI_DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Below this context window Pi's default compaction settings misbehave: `keepRecentTokens` (20000)
 * exceeds half of what is left after `reserveTokens` (16384), so compaction fires again right after
 * it ran. Derived from `20000 > 0.5 × (W − 16384)`.
 */
export const COMPACTION_OVERRIDE_THRESHOLD = 56_384;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1024(value: number): number {
  return Math.round(value / 1024) * 1024;
}

function sanitizeWindow(contextWindow: number): number {
  return Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 0;
}

/**
 * Rough token estimate that is safe for CJK text: ASCII characters count 1/4 token, every other
 * code point counts one token. Deliberately pessimistic for non-ASCII text.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) < 0x80) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4 + other);
}

export interface CompactionBudget {
  /** Proposed `compaction.reserveTokens`. */
  reserve: number;
  /** Proposed `compaction.keepRecentTokens`. */
  keepRecent: number;
}

/**
 * Compaction settings sized for a context window.
 *   reserve    = clamp(round1024(W / 8), 2048, 16384)
 *   keepRecent = clamp(floor(0.35 × (W − reserve)), 1500, 20000)
 */
export function compactionBudget(contextWindow: number): CompactionBudget {
  const w = sanitizeWindow(contextWindow);
  const reserve = clamp(round1024(w / 8), 2048, PI_DEFAULT_RESERVE_TOKENS);
  const keepRecent = clamp(Math.floor((35 * Math.max(0, w - reserve)) / 100), 1500, PI_DEFAULT_KEEP_RECENT_TOKENS);
  return { reserve, keepRecent };
}

/** Whether to offer a `compaction.modelOverrides` entry for a model with this context window. */
export function shouldProposeCompactionOverride(contextWindow: number): boolean {
  const w = sanitizeWindow(contextWindow);
  return w > 0 && w < COMPACTION_OVERRIDE_THRESHOLD;
}

/** Per-tool-result cap used by the guard extension: clamp(floor(0.10 × W), 1000, 12500). */
export function toolOutputCapTokens(contextWindow: number): number {
  return clamp(Math.floor(sanitizeWindow(contextWindow) / 10), 1000, 12_500);
}

/** `maxTokens` written for a detected model: min(16384, floor(W / 4)). */
export function defaultMaxTokens(contextWindow: number): number {
  const w = sanitizeWindow(contextWindow);
  if (w === 0) return PI_DEFAULT_MAX_TOKENS;
  return Math.min(PI_DEFAULT_MAX_TOKENS, Math.floor(w / 4));
}

/**
 * Size of one `web_fetch` page:
 *   clamp(min(0.15 × W, 0.5 × (W − used − reserve)), 500, 8000)
 * `usedTokens` defaults to 0 and `reserve` to the compaction reserve for the window.
 */
export function webFetchBudgetTokens(contextWindow: number, usedTokens = 0, reserve?: number): number {
  const w = sanitizeWindow(contextWindow);
  const used = Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0;
  const res = reserve ?? compactionBudget(w).reserve;
  const share = 0.15 * w;
  const room = 0.5 * (w - used - res);
  return clamp(Math.round(Math.min(share, room)), 500, 8000);
}

/** Size of a `web_search` result list: clamp(0.06 × W, 400, 2500). */
export function webSearchBudgetTokens(contextWindow: number): number {
  return clamp(Math.round(0.06 * sanitizeWindow(contextWindow)), 400, 2500);
}

// ---------------------------------------------------------------------------------------------
// Truncation
// ---------------------------------------------------------------------------------------------

/** Start of the marker the guard extension puts into a truncated tool result. */
export const TRUNCATION_MARKER_PREFIX = "[truncated by pi-atelier:";

/**
 * The marker shown to the model and to the user inside a truncated tool result, e.g.
 * `[truncated by pi-atelier: ~6553/~18210 tokens. Full: /tmp/pi-atelier-x/out.txt]`.
 */
export function formatTruncationMarker(keptTokens: number, totalTokens: number, fullPath?: string): string {
  const tail = fullPath ? ` Full: ${fullPath}` : "";
  return `${TRUNCATION_MARKER_PREFIX} ~${keptTokens}/~${totalTokens} tokens.${tail}]`;
}

/** `head`: keep the beginning. `headTail`: keep 30% from the beginning and 70% from the end (shell output). */
export type TruncationMode = "head" | "headTail";

export interface TruncationResult {
  truncated: boolean;
  /** Kept text from the start. The whole text when nothing was cut. */
  head: string;
  /** Kept text from the end. Empty in `head` mode and when nothing was cut. */
  tail: string;
  /** Estimated tokens of `head` + `tail`. */
  keptTokens: number;
  /** Estimated tokens of the input. */
  totalTokens: number;
}

function tokenWeight(ch: string): number {
  return (ch.codePointAt(0) ?? 0) < 0x80 ? 0.25 : 1;
}

/** Longest prefix of `chars` whose estimated size fits `budget`; prefers to end on a line break. */
function takePrefix(chars: string[], budget: number): number {
  let used = 0;
  let end = 0;
  let lastBreak = -1;
  for (; end < chars.length; end++) {
    const weight = tokenWeight(chars[end] as string);
    if (used + weight > budget) break;
    used += weight;
    if (chars[end] === "\n") lastBreak = end + 1;
  }
  // Snap back to a line boundary when that costs less than a fifth of what was taken.
  if (end < chars.length && lastBreak > 0 && lastBreak >= end * 0.8) return lastBreak;
  return end;
}

/** Longest suffix of `chars` (not reaching below `floor`) that fits `budget`; prefers to start on a line. */
function takeSuffixStart(chars: string[], budget: number, floor: number): number {
  let used = 0;
  let start = chars.length;
  let lastBreak = -1;
  for (; start > floor; start--) {
    const weight = tokenWeight(chars[start - 1] as string);
    if (used + weight > budget) break;
    used += weight;
    if (chars[start - 1] === "\n") lastBreak = start;
  }
  const taken = chars.length - start;
  if (start > floor && lastBreak > 0 && chars.length - lastBreak >= taken * 0.8) return lastBreak;
  return start;
}

/**
 * Cut `text` to roughly `capTokens` estimated tokens. The caller joins `head`, the marker and
 * `tail`; this function never invents text.
 */
export function truncateToTokens(text: string, capTokens: number, mode: TruncationMode = "head"): TruncationResult {
  const totalTokens = estimateTokens(text);
  const cap = Math.max(0, Math.floor(capTokens));
  if (totalTokens <= cap) return { truncated: false, head: text, tail: "", keptTokens: totalTokens, totalTokens };

  const chars = Array.from(text);
  if (mode === "head") {
    const head = chars.slice(0, takePrefix(chars, cap)).join("");
    return { truncated: true, head, tail: "", keptTokens: estimateTokens(head), totalTokens };
  }
  const headEnd = takePrefix(chars, Math.floor(cap * 0.3));
  const tailStart = takeSuffixStart(chars, cap - Math.floor(cap * 0.3), headEnd);
  const head = chars.slice(0, headEnd).join("");
  const tail = chars.slice(tailStart).join("");
  return { truncated: true, head, tail, keptTokens: estimateTokens(head) + estimateTokens(tail), totalTokens };
}
