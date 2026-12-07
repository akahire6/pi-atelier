// Lane 8's gallery entries: the approval dock, plan card, extension dialogs, widgets and the mode pill, frozen at the
// fixture moments that show them. Filter the gallery with "approval/".
//
// Fixture times (src/shared/protocol/fixtures/scenarios.ts):
//   edit-approval   approval from ≈2.9 s to ≈7.9 s
//   multi-approval  0.8–3.8 s: three approvals (edit, nested MCP, bash); 3.8–5.8 s: edit + MCP; 5.8–7.9 s: MCP only
//   plan-card       plan card from ≈0.9 s to ≈5.9 s
//   error-retry     retry countdown 1.2–5.2 s
//   ext-dialogs     select with countdown 0.4–6.4 s, then expired select + confirm, input at 9.4 s, editor at 12.4 s

import type { GalleryEntry } from "../harness/gallery";

const core: GalleryEntry[] = [
  { id: "approval/edit-diff", scenario: "edit-approval", at: 3000, title: "Edit approval: diff, two session rules" },
  {
    id: "approval/three-pending",
    scenario: "multi-approval",
    at: 900,
    title: "Three approvals (edit, MCP, bash): 1/3",
  },
  {
    id: "approval/two-pending",
    scenario: "multi-approval",
    at: 4000,
    title: "Two approvals after the bash was denied",
  },
  {
    id: "approval/nested-mcp",
    scenario: "multi-approval",
    at: 6000,
    title: "Nested MCP call from a codemode script",
  },
  { id: "approval/plan-card", scenario: "plan-card", at: 1500, title: "Plan card (mode pill: Plan)" },
  { id: "approval/plan-questions", scenario: "plan-questions", title: "Plan card: Pi asks questions" },
  { id: "approval/retry", scenario: "error-retry", at: 2000, title: "Retry countdown with cancel" },
  { id: "approval/dialog-select", scenario: "ext-dialogs", at: 1000, title: "Select dialog, 5 s countdown, widget" },
  { id: "approval/dialog-expired", scenario: "ext-dialogs", at: 6600, title: "Expired select + confirm" },
  { id: "approval/dialog-input", scenario: "ext-dialogs", at: 9500, title: "Input dialog" },
  { id: "approval/dialog-editor", scenario: "ext-dialogs", at: 12500, title: "Editor dialog with Open in editor" },
  {
    id: "approval/widgets-status",
    scenario: "ext-dialogs",
    at: 400,
    width: 900,
    location: "editor",
    title: "Widget above the composer, status chips",
  },
  { id: "approval/mode-ask", scenario: "edit-approval", title: "Mode pill: Ask" },
  { id: "approval/mode-untrusted", scenario: "untrusted-workspace", title: "Untrusted: only Ask and Plan" },
];

const variants: GalleryEntry[] = (
  [
    {
      id: "approval/narrow-three",
      scenario: "multi-approval",
      at: 900,
      width: 280,
      title: "280 px: icon + key buttons",
    },
    { id: "approval/narrow-plan", scenario: "plan-card", at: 1500, width: 280, title: "280 px: plan card" },
    { id: "approval/narrow-dialog", scenario: "ext-dialogs", at: 6600, width: 280, title: "280 px: expired + confirm" },
    {
      id: "approval/editor-edit",
      scenario: "edit-approval",
      at: 3000,
      width: 900,
      location: "editor",
      config: { maxContentWidth: 720 },
      title: "Editor tab: edit approval",
    },
    {
      id: "approval/typing-draft",
      scenario: "multi-approval",
      at: 900,
      draft: "also check the flaky test",
      title: "Approvals while a draft is being typed",
    },
  ] satisfies GalleryEntry[]
).map((entry) => ({ ...entry, intermediate: true }));

export const galleryEntries: GalleryEntry[] = [...core, ...variants];
