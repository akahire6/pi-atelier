// Scroll position helpers for MessageList. They read layout (getBoundingClientRect), so call them from effects and
// event handlers, never during render.

import type { ScrollAnchor } from "../platform";

export interface MeasuredAnchor extends ScrollAnchor {
  /** `scrollTop` when the anchor was measured. */
  scrollTop: number;
}

/** Pixels from the bottom below which the view counts as "at the bottom" (following). */
export const BOTTOM_SLACK = 4;

/** Transcript rows (tool cards inside them carry `data-row-id` too). */
export const ROW_SELECTOR = "article[data-row-id]";

export function distanceFromBottom(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export function findRowElement(scroller: HTMLElement, rowId: string): HTMLElement | null {
  const cssEscape = (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS?.escape;
  if (cssEscape) return scroller.querySelector<HTMLElement>(`article[data-row-id="${cssEscape(rowId)}"]`);
  for (const el of scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR)) if (el.dataset.rowId === rowId) return el;
  return null;
}

/**
 * The first row visible at the top of the scroller and how far the viewport's top edge is below that row's top edge.
 * Turns are searched by bisection (they never overlap), rows linearly inside the turn. A user row pinned at the top
 * (sticky prompt) is skipped in favor of the row it covers, whose position is the real reading position.
 */
export function measureAnchor(scroller: HTMLElement): MeasuredAnchor | null {
  const top = scroller.getBoundingClientRect().top;
  const turns = scroller.querySelectorAll<HTMLElement>(".pia-turn");
  let lo = 0;
  let hi = turns.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = turns[mid]?.getBoundingClientRect();
    if (rect && rect.bottom > top + 0.5) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  const turn = found >= 0 ? turns[found] : undefined;
  if (!turn) return null;
  const rows = [...turn.querySelectorAll<HTMLElement>(`:scope > ${ROW_SELECTOR}`)];
  const visible = rows
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > top + 0.5);
  const pick =
    visible.find(({ el, rect }) => !(el.dataset.kind === "user" && Math.abs(rect.top - top) < 1)) ?? visible[0];
  if (!pick) return null;
  return { rowId: pick.el.dataset.rowId ?? "", offset: Math.round(top - pick.rect.top), scrollTop: scroller.scrollTop };
}

/** Scrolls so that `anchor.rowId` sits `anchor.offset` px above the viewport top. False when the row is not loaded. */
export function applyAnchor(scroller: HTMLElement, anchor: ScrollAnchor): boolean {
  const el = findRowElement(scroller, anchor.rowId);
  if (!el) return false;
  const delta = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + anchor.offset;
  if (Math.abs(delta) >= 0.5) scroller.scrollTop += delta;
  return true;
}
