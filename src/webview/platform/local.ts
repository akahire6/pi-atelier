// Writers for the webview-local part of the store. Every change produces a new `local` object, which the
// platform persists (debounced) when a persisted field changed.

import type { ApprovalId } from "@shared/protocol/viewmodel";
import { capExpanded, type DraftState, EMPTY_DRAFT, type ScrollAnchor } from "./persist";
import type { ChatStoreApi, LocalUiState } from "./store";

export interface LocalActions {
  /** Replaces the draft. A string puts the caret at its end. */
  setDraft(draft: DraftState | string): void;
  /** Saves where the transcript is scrolled to; null means "following the bottom". */
  setScrollAnchor(anchor: ScrollAnchor | null): void;
  /** Records a manual expand (true) or collapse (false) of a card; null forgets the override. */
  setExpanded(key: string, open: boolean | null): void;
  setDockSelection(id: ApprovalId | null): void;
  /** Stashes the current draft and replaces it (host `setDraft`). An empty draft keeps the earlier stash. */
  replaceDraftWithStash(text: string): void;
  /**
   * Puts the stashed draft back. The text it replaces is stashed in turn (when not empty), so nothing typed is lost.
   * Returns false when there is nothing to restore.
   */
  restoreStashedDraft(): boolean;
  /** Forgets the stashed draft. */
  discardStashedDraft(): void;
}

function draftOf(value: DraftState | string): DraftState {
  if (typeof value !== "string") return value;
  return { text: value, selectionStart: value.length, selectionEnd: value.length };
}

function sameDraft(a: DraftState, b: DraftState): boolean {
  return a.text === b.text && a.selectionStart === b.selectionStart && a.selectionEnd === b.selectionEnd;
}

export function createLocalActions(store: ChatStoreApi): LocalActions {
  const update = (fn: (local: LocalUiState) => LocalUiState) => {
    const current = store.getState().local;
    const next = fn(current);
    if (next !== current) store.setState({ local: next });
  };

  return {
    setDraft(value) {
      const draft = draftOf(value);
      update((local) => (sameDraft(local.draft, draft) ? local : { ...local, draft }));
    },
    setScrollAnchor(anchor) {
      update((local) => {
        const prev = local.scrollAnchor;
        if (prev === anchor) return local;
        if (prev && anchor && prev.rowId === anchor.rowId && Math.abs(prev.offset - anchor.offset) < 1) return local;
        return { ...local, scrollAnchor: anchor };
      });
    },
    setExpanded(key, open) {
      update((local) => {
        const has = Object.hasOwn(local.expanded, key);
        if (open === null) {
          if (!has) return local;
          const { [key]: _removed, ...rest } = local.expanded;
          return { ...local, expanded: rest };
        }
        if (has && local.expanded[key] === open) return local;
        // Delete first so the key moves to the end (newest), which `capExpanded` relies on.
        const { [key]: _old, ...rest } = local.expanded;
        return { ...local, expanded: capExpanded({ ...rest, [key]: open }) };
      });
    },
    setDockSelection(id) {
      update((local) => (local.dockSelection === id ? local : { ...local, dockSelection: id }));
    },
    replaceDraftWithStash(text) {
      update((local) => ({
        ...local,
        stashedDraft: local.draft.text.length > 0 ? local.draft : local.stashedDraft,
        draft: draftOf(text),
      }));
    },
    restoreStashedDraft() {
      const stashed = store.getState().local.stashedDraft;
      if (!stashed) return false;
      update((local) => ({
        ...local,
        draft: stashed ?? EMPTY_DRAFT,
        stashedDraft: local.draft.text.length > 0 && local.draft.text !== stashed.text ? local.draft : null,
      }));
      return true;
    },
    discardStashedDraft() {
      update((local) => (local.stashedDraft === null ? local : { ...local, stashedDraft: null }));
    },
  };
}
