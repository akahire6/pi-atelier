// Toast queue. Anything may push a toast; `<ToastHost/>` (ui/Toast) renders the queue above the composer.
// Text must already be localized by the caller (see ./codes for host codes).

import { createStore, type StoreApi } from "zustand/vanilla";

export type ToastLevel = "info" | "warning" | "error";

export interface ToastAction {
  /** Localized button label. */
  label: string;
  run(): void;
}

export interface ToastItem {
  id: number;
  level: ToastLevel;
  /** Localized main text. */
  title: string;
  /** Raw detail shown below the title (an extension's message, a path). Not localized. */
  detail?: string;
  /**
   * Sticky toasts stay until dismissed. Errors and toasts with an action are always sticky (there must be time to read
   * and to act: WCAG 2.2.1); warnings are by default; info is not unless asked.
   */
  sticky: boolean;
  action?: ToastAction;
}

export type ToastInput = Omit<ToastItem, "id" | "sticky"> & { sticky?: boolean };

/** At most this many toasts are kept; the oldest non-sticky ones go first. */
export const MAX_TOASTS = 4;

export interface ToastQueue {
  readonly store: StoreApi<{ toasts: readonly ToastItem[] }>;
  show(toast: ToastInput): number;
  dismiss(id: number): void;
  clear(): void;
}

export function createToastQueue(): ToastQueue {
  const store = createStore<{ toasts: readonly ToastItem[] }>()(() => ({ toasts: [] }));
  let nextId = 1;
  return {
    store,
    show(input) {
      const id = nextId++;
      const sticky = input.level === "error" || input.action !== undefined || (input.sticky ?? input.level !== "info");
      const toast: ToastItem = { ...input, id, sticky };
      let toasts = [...store.getState().toasts, toast];
      while (toasts.length > MAX_TOASTS) {
        const drop = toasts.findIndex((item) => !item.sticky);
        toasts = toasts.filter((_, index) => index !== (drop === -1 ? 0 : drop));
      }
      store.setState({ toasts });
      return id;
    },
    dismiss(id) {
      const toasts = store.getState().toasts;
      if (toasts.some((item) => item.id === id)) store.setState({ toasts: toasts.filter((item) => item.id !== id) });
    },
    clear() {
      store.setState({ toasts: [] });
    },
  };
}
