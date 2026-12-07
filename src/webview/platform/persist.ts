// Webview-local UI state that survives the view being hidden, moved or restored (`vscode.getState/setState`).
//
// Only small things are persisted: the draft (text and selection), the scroll anchor, and the cards the user
// expanded or collapsed by hand. Writes are debounced because the draft changes on every keystroke.

import type { RowId } from "@shared/protocol/viewmodel";
import type { HostConnection } from "./host";

export interface DraftState {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

/**
 * Where the transcript was scrolled to: the first row visible at the top of the viewport, and how far (in CSS
 * pixels) the viewport's top edge is below that row's top edge. `null` means "at the bottom, following".
 */
export interface ScrollAnchor {
  rowId: RowId;
  offset: number;
}

/**
 * The object passed to `vscode.setState`. Its shape is a contract with the host: the editor-tab serializer
 * (src/host/webview/chatHub.ts) reads `sessionKey` from the TOP LEVEL of this object after a window reload to
 * rebind the restored tab. Keep `sessionKey` (and `seq`) top-level when changing anything here.
 */
export interface PersistedUiState {
  v: 1;
  /**
   * The session this webview shows (from the last snapshot), or null before the first snapshot.
   * `expanded` and `scrollAnchor` belong to it and are dropped when a snapshot has another key.
   */
  sessionKey: string | null;
  /** Revision of the last applied snapshot / batch when the state was written. For the `ready` message (logs). */
  seq?: number;
  draft: DraftState;
  scrollAnchor: ScrollAnchor | null;
  /** Manual expand (true) / collapse (false) overrides, keyed by row id or tool call id. */
  expanded: Record<string, boolean>;
}

export const EMPTY_DRAFT: DraftState = { text: "", selectionStart: 0, selectionEnd: 0 };

/** Upper bound on remembered expansion overrides; the oldest are dropped first. */
export const MAX_EXPANDED = 1000;
/** Upper bound on a persisted draft, in characters (setState is synchronous IPC). */
export const MAX_DRAFT_CHARS = 200_000;

export function emptyPersisted(): PersistedUiState {
  return { v: 1, sessionKey: null, draft: EMPTY_DRAFT, scrollAnchor: null, expanded: {} };
}

function clampInt(value: unknown, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min;
}

/** Keeps the newest `max` entries (object insertion order is chronological). */
export function capExpanded(expanded: Record<string, boolean>, max = MAX_EXPANDED): Record<string, boolean> {
  const keys = Object.keys(expanded);
  if (keys.length <= max) return expanded;
  const out: Record<string, boolean> = {};
  for (const key of keys.slice(keys.length - max)) out[key] = expanded[key] === true;
  return out;
}

/** Turns whatever `getState()` returned (possibly from an older version, or nothing) into a valid state. */
export function sanitizePersisted(raw: unknown): PersistedUiState {
  const out = emptyPersisted();
  if (raw === null || typeof raw !== "object") return out;
  const input = raw as Record<string, unknown>;
  if (input.v !== 1) return out;

  if (typeof input.sessionKey === "string") out.sessionKey = input.sessionKey;
  if (out.sessionKey !== null && typeof input.seq === "number" && Number.isInteger(input.seq) && input.seq >= 0) {
    out.seq = input.seq;
  }

  const draft = input.draft as Record<string, unknown> | null | undefined;
  if (draft && typeof draft === "object" && typeof draft.text === "string") {
    const text = draft.text.slice(0, MAX_DRAFT_CHARS);
    const selectionStart = clampInt(draft.selectionStart, 0, text.length);
    const selectionEnd = Math.max(selectionStart, clampInt(draft.selectionEnd, 0, text.length));
    out.draft = { text, selectionStart, selectionEnd };
  }

  const anchor = input.scrollAnchor as Record<string, unknown> | null | undefined;
  if (anchor && typeof anchor === "object" && typeof anchor.rowId === "string" && anchor.rowId.length > 0) {
    const offset = typeof anchor.offset === "number" && Number.isFinite(anchor.offset) ? anchor.offset : 0;
    out.scrollAnchor = { rowId: anchor.rowId, offset };
  }

  const expanded = input.expanded;
  if (expanded && typeof expanded === "object" && !Array.isArray(expanded)) {
    const clean: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(expanded as Record<string, unknown>)) {
      if (typeof value === "boolean" && key.length > 0 && key.length <= 512) clean[key] = value;
    }
    out.expanded = capExpanded(clean);
  }
  return out;
}

export interface Persister {
  /** Writes the current state after the delay; further calls before then are merged into that one write. */
  schedule(): void;
  /** Writes the current state now (`pagehide`, view hidden, session key changed). */
  flush(): void;
  /** Writes a pending state and stops. */
  dispose(): void;
}

/** Writes nothing: an incognito chat keeps no UI state in VS Code. */
export const NO_PERSISTER: Persister = Object.freeze({ schedule() {}, flush() {}, dispose() {} });

/**
 * Debounced `setState`. The state is read with `read()` at write time, so a write always carries the newest
 * draft and `seq`; at most one write happens per `delayMs` while the user types.
 */
export function createPersister(
  host: Pick<HostConnection, "setState">,
  read: () => PersistedUiState,
  options: { delayMs?: number } = {},
): Persister {
  const delayMs = options.delayMs ?? 250;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const write = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!disposed) host.setState(read());
  };

  return {
    schedule() {
      if (timer === null && !disposed) timer = setTimeout(write, delayMs);
    },
    flush: write,
    dispose() {
      if (timer !== null) write();
      disposed = true;
    },
  };
}
