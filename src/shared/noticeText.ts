// Text for VS Code notifications (security audit 2026-12-03, B-2). VS Code reads `[label](command:id?args)`,
// `[label](https://…)` and `[label](file:…)` in a notification message as a link, and a command link runs the command
// with those arguments when it is clicked, in Restricted Mode too. Notifications quote what the model, MCP servers
// and other processes wrote, so every message goes through `safeNoticeText`.

import { revealHiddenText } from "@shared/hiddenChars";

/**
 * `text` as a notification may show it: no `](` (the one place every link needs), and invisible characters as
 * visible labels (`⟨U+202E⟩`). The words themselves are kept.
 */
export function safeNoticeText(text: string): string {
  return revealHiddenText(text).replace(/\]\(/g, "] (");
}
