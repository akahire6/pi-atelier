// Lane 7's gallery entries: the composer and the context meter in the states that matter. A draft whose caret is
// right after `@…` or a leading `/…` opens its popup on mount, so the popups are visible in the gallery too.

import type { GalleryEntry } from "../harness/gallery";

export const galleryEntries: GalleryEntry[] = [
  {
    id: "composer/idle-highlights",
    scenario: "stream-thinking-answer",
    draft: "fix the refresh in @src/auth.ts#L10-L24 and keep @README.md in sync",
    title: "Composer idle, references highlighted",
  },
  {
    id: "composer/running-queue",
    scenario: "queue-steer-followup",
    at: 2000,
    draft: "and mention the rename in the changelog",
    title: "Running: steer + follow-up queued, Stop",
  },
  {
    id: "composer/mention-popup",
    scenario: "stream-thinking-answer",
    // "se" brings up the selection (named by the popup, like problems and terminal) before the files.
    draft: "look at @se",
    height: 720,
    title: "@ mention popup",
  },
  {
    id: "composer/slash-popup",
    scenario: "stream-thinking-answer",
    draft: "/",
    height: 720,
    title: "/ command palette",
  },
  {
    id: "composer/tray-chips",
    scenario: "tool-gallery",
    title: "Tray: suggested + on chips, image on a no-vision model",
  },
  {
    id: "composer/shell",
    scenario: "stream-thinking-answer",
    draft: "!! git status --short",
    title: "!! shell command (not added to context)",
  },
  {
    id: "composer/japanese",
    scenario: "japanese-cjk",
    draft:
      "トークン更新の不具合を直して、@src/auth.ts の変更点を日本語で説明してください。句読点や「かぎ括弧」も折り返します。",
    title: "Japanese draft with a reference",
  },
  {
    id: "composer/narrow-running",
    scenario: "queue-steer-followup",
    at: 2000,
    width: 280,
    draft: "@src/payment/checkout.ts#L1-L40 too",
    title: "280 px: queue, pickers, meter",
  },
  {
    id: "composer/narrow-slash",
    scenario: "stream-thinking-answer",
    width: 280,
    height: 720,
    draft: "/co",
    title: "280 px: command palette",
  },
  {
    id: "composer/meter-96",
    scenario: "compaction",
    at: 0,
    title: "Context 96 % (error tone)",
    intermediate: true,
  },
  {
    id: "composer/meter-after-compaction",
    scenario: "compaction",
    at: 4000,
    title: "Context after compaction: —",
    intermediate: true,
  },
  {
    id: "composer/meter-70",
    scenario: "long-session",
    at: 0,
    title: "Context 70 % (warning tone)",
    intermediate: true,
  },
  {
    id: "composer/mod-enter",
    scenario: "stream-thinking-answer",
    config: { sendKey: "modEnter", enterWhileStreaming: "followUp" },
    draft: "multi-line\ndraft with Cmd+Enter to send",
    title: "sendKey = modEnter",
    intermediate: true,
  },
];
