// Localized labels and icons for tool cards. One literal `l10n.t` per case so the extractor sees every string.

import type { ToolKind } from "@shared/protocol/common";
import type { DeniedVM, ToolPhase } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";

export function phaseText(phase: ToolPhase): string {
  switch (phase) {
    case "args":
      return l10n.t("Receiving arguments");
    case "pending":
      return l10n.t("Queued");
    case "approval":
      return l10n.t("Waiting for approval");
    case "running":
      return l10n.t("Running");
    case "done":
      return l10n.t("Done");
    case "error":
      return l10n.t("Failed");
    case "denied":
      return l10n.t("Denied");
    case "aborted":
      return l10n.t("Stopped");
  }
}

/** Who refused the call (shown with the user's feedback and the exact refusal text). */
export function deniedByText(by: DeniedVM["by"]): string {
  switch (by) {
    case "user":
      return l10n.t("Denied by you");
    case "policy":
      return l10n.t("Denied by the approval policy");
    case "plan":
      return l10n.t("Blocked by plan mode (read-only)");
  }
}

/** Codicon for a tool kind. */
export function kindIcon(kind: ToolKind | string): string {
  switch (kind) {
    case "read":
      return "file";
    case "bash":
      return "terminal";
    case "edit":
      return "edit";
    case "write":
      return "new-file";
    case "grep":
      return "search";
    case "find":
      return "search-fuzzy";
    case "ls":
      return "list-tree";
    case "webSearch":
      return "globe";
    case "webFetch":
      return "cloud-download";
    case "mcp":
      return "plug";
    case "codemode":
      return "file-code";
    case "toolSearch":
      return "tools";
    default:
      return "symbol-misc";
  }
}
