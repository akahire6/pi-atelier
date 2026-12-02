// Screen-reader announcements through two visually hidden live regions (rendered by `<LiveRegions/>` in ui/).
//
// Streaming text is never a live region (it would be read token by token). Announce coarse events instead:
// "run started", "tool finished", "approval needed". Use "assertive" only for things that need an answer now
// (approval requests, blocking dialogs).

import { createStore, type StoreApi } from "zustand/vanilla";

export type Politeness = "polite" | "assertive";

export interface AnnouncerState {
  polite: string;
  assertive: string;
}

export interface Announcer {
  readonly store: StoreApi<AnnouncerState>;
  /** Announces localized text. Repeating the same text announces it again. */
  announce(message: string, politeness?: Politeness): void;
  dispose(): void;
}

/** Delay between clearing a region and writing the new text, so identical messages are read again. */
const REWRITE_DELAY_MS = 60;

export function createAnnouncer(): Announcer {
  const store = createStore<AnnouncerState>()(() => ({ polite: "", assertive: "" }));
  const timers: Record<Politeness, ReturnType<typeof setTimeout> | null> = { polite: null, assertive: null };
  return {
    store,
    announce(message, politeness = "polite") {
      const timer = timers[politeness];
      if (timer !== null) clearTimeout(timer);
      store.setState({ [politeness]: "" } as Partial<AnnouncerState>);
      timers[politeness] = setTimeout(() => {
        timers[politeness] = null;
        store.setState({ [politeness]: message } as Partial<AnnouncerState>);
      }, REWRITE_DELAY_MS);
    },
    dispose() {
      for (const key of ["polite", "assertive"] as const) {
        const timer = timers[key];
        if (timer !== null) clearTimeout(timer);
        timers[key] = null;
      }
    },
  };
}
