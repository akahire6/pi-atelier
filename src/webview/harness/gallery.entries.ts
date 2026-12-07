// Lane 4's gallery entries: the final state of every fixture scenario, plus the interesting moments in between.
// Other lanes add theirs in src/webview/<lane>/gallery.entries.ts (see ./gallery.ts).

import { SCENARIOS } from "@shared/protocol/fixtures";
import type { GalleryEntry } from "./gallery";

/** Scenarios shown as an incognito chat (the flag lives in the init payload, not in the snapshot). */
const INCOGNITO_SCENARIOS = new Set(["incognito-chat"]);

const finals: GalleryEntry[] = SCENARIOS.map((scenario) => ({
  id: `final/${scenario.id}`,
  scenario: scenario.id,
  ...(INCOGNITO_SCENARIOS.has(scenario.id) ? { incognito: true, location: "editor" as const, width: 600 } : {}),
}));

const moments: GalleryEntry[] = (
  [
    { id: "at/onboarding-pi-missing/0", scenario: "onboarding-pi-missing", at: 0, title: "Pi not found (panel)" },
    { id: "at/onboarding-no-model/0", scenario: "onboarding-no-model", at: 0, title: "No model (panel)" },
    {
      id: "at/onboarding-no-model/2000",
      scenario: "onboarding-no-model",
      at: 2000,
      title: "No model, 2 servers found",
    },
    { id: "at/onboarding-server-down/0", scenario: "onboarding-server-down", at: 0, title: "Server down (banner)" },
    {
      id: "at/incognito-chat/0",
      scenario: "incognito-chat",
      at: 0,
      incognito: true,
      location: "editor",
      width: 600,
      title: "Incognito chat, empty",
    },
    { id: "at/process-crashed/0", scenario: "process-crashed", at: 0, title: "Streaming before the crash" },
    { id: "at/stream-thinking-answer/2400", scenario: "stream-thinking-answer", at: 2400, title: "Thinking ticker" },
    {
      id: "at/stream-thinking-answer/3400",
      scenario: "stream-thinking-answer",
      at: 3400,
      title: "Answer mid-stream, open fence",
    },
    { id: "at/tools-read-bash/3500", scenario: "tools-read-bash", at: 3500, title: "bash running, live tail" },
    {
      id: "at/edit-approval/1900",
      scenario: "edit-approval",
      at: 1900,
      title: "Edit args streaming, provisional diff",
    },
    { id: "at/edit-approval/3000", scenario: "edit-approval", at: 3000, title: "Edit awaiting approval" },
    { id: "at/multi-approval/900", scenario: "multi-approval", at: 900, title: "Three approvals (1/3)" },
    { id: "at/error-retry/2000", scenario: "error-retry", at: 2000, title: "Retry countdown" },
    { id: "at/compaction/1000", scenario: "compaction", at: 1000, title: "Compaction running" },
    { id: "at/long-session/0", scenario: "long-session", at: 0, title: "Long session, first page" },
    { id: "at/ext-dialogs/1000", scenario: "ext-dialogs", at: 1000, title: "Select dialog with countdown" },
    { id: "at/ext-dialogs/6600", scenario: "ext-dialogs", at: 6600, title: "Expired select + confirm" },
    { id: "at/ext-dialogs/9500", scenario: "ext-dialogs", at: 9500, title: "Input dialog" },
    { id: "at/ext-dialogs/12500", scenario: "ext-dialogs", at: 12500, title: "Editor dialog" },
    {
      id: "at/queue-steer-followup/2000",
      scenario: "queue-steer-followup",
      at: 2000,
      title: "Steer + follow-up queued",
    },
    { id: "at/plan-card/1500", scenario: "plan-card", at: 1500, title: "Plan card" },
    { id: "at/japanese-cjk/2600", scenario: "japanese-cjk", at: 2600, title: "Japanese mid-stream" },
    { id: "at/tool-gallery/0", scenario: "tool-gallery", at: 0, title: "Tool gallery, !! command running" },
  ] satisfies GalleryEntry[]
).map((entry) => ({ ...entry, intermediate: true }));

const narrow: GalleryEntry[] = (
  [
    { id: "narrow/multi-approval", scenario: "multi-approval", at: 900, width: 280, title: "280 px: three approvals" },
    {
      id: "narrow/onboarding-pi-missing",
      scenario: "onboarding-pi-missing",
      at: 0,
      width: 280,
      title: "280 px: Pi missing",
    },
    {
      id: "editor/tool-gallery",
      scenario: "tool-gallery",
      width: 900,
      location: "editor",
      config: { maxContentWidth: 720 },
      title: "Editor tab, 720 px column",
    },
  ] satisfies GalleryEntry[]
).map((entry) => ({ ...entry, intermediate: true }));

export const galleryEntries: GalleryEntry[] = [...finals, ...moments, ...narrow];
