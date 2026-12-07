// The gallery's entry type. Any lane can add entries without touching the harness: create
// `src/webview/<your-lane>/gallery.entries.ts` exporting `galleryEntries: GalleryEntry[]`; the gallery page picks
// up every such file with `import.meta.glob`. Entries only select a fixture scenario and a moment in it (plus
// view options): new *states* belong in src/shared/protocol/fixtures (ask the integrator), not in a lane.

import type { UiConfig } from "@shared/protocol/messages";

export interface GalleryEntry {
  /** Unique across all lanes; prefix with your lane, e.g. "tools/bash-running". */
  id: string;
  /** A fixture scenario id (see SCENARIOS) or a synthetic harness source id. */
  scenario: string;
  /** Scenario time in ms; every step at or before it is applied. Omit for the final state. */
  at?: number;
  title?: string;
  /** Overrides of the page-wide width / height for this cell. */
  width?: number;
  height?: number;
  location?: "sidebar" | "editor";
  /** Mount as an incognito chat. */
  incognito?: boolean;
  config?: Partial<UiConfig>;
  /** Manual expand (true) / collapse (false) overrides, keyed by row id or tool call id. */
  expanded?: Record<string, boolean>;
  /** Draft text in the composer. */
  draft?: string;
  /** Shown only when "intermediate states" is ticked (keeps the default grid short). */
  intermediate?: boolean;
}
