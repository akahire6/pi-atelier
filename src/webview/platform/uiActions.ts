// One-off UI instructions from the host (`{ type: "ui", action }`), fanned out to whichever component handles them.
//
// The platform handles `toast`, `cycleDensity` and `setDraft` itself and then also emits them here, so a
// component can react too (the composer focuses itself after `setDraft`). Everything else is only emitted:
//   focusInput / blurInput / insertText / setDraft  → composer (lane 7)
//   focusApproval                                    → approval dock (lane 8)
//   scrollToRow / scrollToBottom                     → transcript (lane 5)
//   openPicker                                       → composer pickers (lane 7) / mode picker (lane 8)
// Subscribe with `useUiAction(kind, handler)` from ./react.

import type { UiAction } from "@shared/protocol/messages";

export type UiActionKind = UiAction["t"];
export type UiActionOf<K extends UiActionKind> = Extract<UiAction, { t: K }>;

export interface UiActionBus {
  on<K extends UiActionKind>(kind: K, handler: (action: UiActionOf<K>) => void): () => void;
  /** Delivers an action to its handlers. Returns the number of handlers that received it. */
  emit(action: UiAction): number;
}

export function createUiActionBus(): UiActionBus {
  const handlers = new Map<UiActionKind, Set<(action: UiAction) => void>>();
  return {
    on(kind, handler) {
      let set = handlers.get(kind);
      if (!set) {
        set = new Set();
        handlers.set(kind, set);
      }
      const entry = handler as (action: UiAction) => void;
      set.add(entry);
      return () => {
        set.delete(entry);
      };
    },
    emit(action) {
      const set = handlers.get(action.t);
      if (!set) return 0;
      for (const handler of [...set]) handler(action);
      return set.size;
    },
  };
}
