// Lane 5's gallery entries: transcript and Markdown states (see src/webview/harness/gallery.ts).

import type { GalleryEntry } from "../harness/gallery";

export const galleryEntries: GalleryEntry[] = [
  // Streaming Markdown
  {
    id: "transcript/streaming-open-fence",
    scenario: "stream-thinking-answer",
    at: 3400,
    title: "Answer streaming, open fence (plain)",
  },
  {
    id: "transcript/answer-highlighted",
    scenario: "stream-thinking-answer",
    title: "Finished answer: highlighted code, footer",
  },
  {
    id: "transcript/thinking-ticker",
    scenario: "stream-thinking-answer",
    at: 2400,
    title: "Thinking ticker (collapsed)",
  },
  {
    id: "transcript/thinking-preview",
    scenario: "stream-thinking-answer",
    config: { thinking: "preview" },
    title: "Thinking: preview setting",
    intermediate: true,
  },
  {
    id: "transcript/thinking-expanded",
    scenario: "stream-thinking-answer",
    config: { thinking: "expanded" },
    title: "Thinking: expanded setting",
    intermediate: true,
  },
  // Japanese, CJK emphasis, table, math
  { id: "transcript/japanese", scenario: "japanese-cjk", title: "Japanese: CJK emphasis, table, inline math" },
  {
    id: "transcript/japanese-streaming",
    scenario: "japanese-cjk",
    at: 2600,
    title: "Japanese mid-stream (3 chars per flush)",
    intermediate: true,
  },
  {
    id: "transcript/math-off",
    scenario: "japanese-cjk",
    config: { renderMath: false },
    title: "renderMath off: TeX source",
    intermediate: true,
  },
  // Compaction, paging
  { id: "transcript/compaction", scenario: "compaction", title: "Compaction divider, earlier rows dimmed" },
  {
    id: "transcript/compaction-running",
    scenario: "compaction",
    at: 1000,
    title: "Compaction running",
    intermediate: true,
  },
  {
    id: "transcript/long-session-first-page",
    scenario: "long-session",
    at: 0,
    title: "Long session: first page + load earlier",
  },
  {
    id: "transcript/long-session-all",
    scenario: "long-session",
    title: "Long session: all pages loaded",
    intermediate: true,
  },
  // Densities
  { id: "transcript/density-focus", scenario: "tool-gallery", config: { density: "focus" }, title: "Density: focus" },
  {
    id: "transcript/density-standard",
    scenario: "tool-gallery",
    config: { density: "standard" },
    title: "Density: standard",
  },
  {
    id: "transcript/density-verbose",
    scenario: "tool-gallery",
    config: { density: "verbose" },
    title: "Density: verbose (system row open)",
  },
  {
    id: "transcript/density-focus-tools",
    scenario: "tools-read-bash",
    config: { density: "focus" },
    title: "Density: focus, failed bash stays visible",
    intermediate: true,
  },
  // Statuses and user rows
  { id: "transcript/error-row", scenario: "error-retry", title: "Provider error with Retry", intermediate: true },
  { id: "transcript/stopped", scenario: "process-crashed", title: "Interrupted answer + notice", intermediate: true },
  {
    id: "transcript/steer-followup",
    scenario: "queue-steer-followup",
    title: "Steered and follow-up messages",
    intermediate: true,
  },
  {
    id: "transcript/narrow",
    scenario: "tool-gallery",
    width: 280,
    title: "280 px: branch pager, label, chips",
    intermediate: true,
  },
  {
    id: "transcript/timestamps",
    scenario: "stream-thinking-answer",
    config: { showTimestamps: true, pinPrompt: false },
    title: "Timestamps on, prompt not pinned",
    intermediate: true,
  },
  {
    id: "transcript/sent-text",
    scenario: "stream-thinking-answer",
    expanded: { "u1:sent": true },
    title: "Sent-text toggle open",
    intermediate: true,
  },
];
