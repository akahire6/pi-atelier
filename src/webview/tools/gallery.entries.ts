// Lane 6's gallery entries: every tool card kind and phase the fixture scenarios reach, at the three densities.
// Cards appear in a cell once lane 5's MessageList renders `<ToolCard>` / `<ToolGroup>`. Expansion overrides use
// tool call ids. Times come from the scenarios in src/shared/protocol/fixtures/scenarios.ts.

import type { GalleryEntry } from "../harness/gallery";

const entries: GalleryEntry[] = [
  // tools-read-bash: read args → pending → running → done (deferred result), bash running tail → error.
  { id: "tools/read-args", scenario: "tools-read-bash", at: 1060, title: "read: arguments streaming" },
  { id: "tools/read-pending", scenario: "tools-read-bash", at: 1150, title: "read: queued" },
  { id: "tools/read-running", scenario: "tools-read-bash", at: 1250, title: "read: running" },
  {
    id: "tools/read-done",
    scenario: "tools-read-bash",
    at: 1400,
    expanded: { t1: true },
    title: "read: code preview, deferred result",
  },
  { id: "tools/bash-args", scenario: "tools-read-bash", at: 2040, title: "bash: arguments streaming" },
  { id: "tools/bash-running", scenario: "tools-read-bash", at: 3500, title: "bash: running, live ANSI tail" },
  { id: "tools/bash-error", scenario: "tools-read-bash", title: "bash: exit 1, auto-expanded" },

  // edit-approval: provisional diff while the arguments stream, approval, running, done.
  { id: "tools/edit-args-early", scenario: "edit-approval", at: 1700, title: "edit: arguments, no preview yet" },
  { id: "tools/edit-provisional", scenario: "edit-approval", at: 1900, title: "edit: provisional diff (streaming)" },
  { id: "tools/edit-approval", scenario: "edit-approval", at: 3000, title: "edit: waiting for approval" },
  { id: "tools/edit-running", scenario: "edit-approval", at: 7000, title: "edit: running" },
  { id: "tools/edit-done", scenario: "edit-approval", title: "edit: applied" },

  // multi-approval: edit approval, bash pending → approval → denied with feedback, codemode with a nested MCP call.
  {
    id: "tools/multi-initial",
    scenario: "multi-approval",
    at: 0,
    title: "edit approval, bash queued, codemode child approval",
  },
  { id: "tools/bash-approval", scenario: "multi-approval", at: 900, title: "bash: waiting for approval" },
  {
    id: "tools/bash-denied-user",
    scenario: "multi-approval",
    at: 4000,
    expanded: { t2: true },
    title: "bash: denied by the user, with feedback",
  },
  {
    id: "tools/codemode-done",
    scenario: "multi-approval",
    expanded: { t3: true, "t3/1": true },
    title: "codemode: script, timeline, unsaved child results",
  },

  // tool-gallery: one finished card per kind.
  { id: "tools/gallery-standard", scenario: "tool-gallery", title: "Every kind, standard density" },
  {
    id: "tools/gallery-expanded",
    scenario: "tool-gallery",
    height: 1600,
    expanded: { g1: true, g2: true, g4: true, g5: true, g6: true, g7: true, g8: true, g9: true, g10: true },
    title: "Every kind, all cards open",
  },
  { id: "tools/gallery-focus", scenario: "tool-gallery", config: { density: "focus" }, title: "focus density" },
  {
    id: "tools/gallery-verbose",
    scenario: "tool-gallery",
    height: 2400,
    config: { density: "verbose" },
    title: "verbose density",
  },
  { id: "tools/gallery-narrow", scenario: "tool-gallery", width: 280, title: "280 px sidebar" },
  { id: "tools/grep", scenario: "plan-card", at: 0, expanded: { t1: true }, title: "grep: grouped matches" },
  {
    id: "tools/multi-focus",
    scenario: "multi-approval",
    at: 900,
    config: { density: "focus" },
    title: "focus: approvals stay visible",
  },
];

export const galleryEntries: GalleryEntry[] = entries.map((entry) =>
  entry.id === "tools/gallery-standard" || entry.id === "tools/bash-running" || entry.id === "tools/edit-provisional"
    ? entry
    : { ...entry, intermediate: true },
);
