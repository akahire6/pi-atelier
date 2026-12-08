// Localized names for the codes lane 8 renders: approval kinds and reasons, rule match kinds and scopes, modes.
// One literal `l10n.t` per case so the extractor sees every string (design §13).

import type { PermissionMode } from "@shared/protocol/common";
import type { ApprovalKind, ApprovalReason, ApprovalVM, SuggestedRuleVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import type { Formatters } from "../platform";

/** The mode's name. The keys are shared with the host's mode QuickPick (same comment, same translation). */
export function modeLabel(mode: PermissionMode): string {
  switch (mode) {
    case "ask":
      return l10n.t({ message: "Ask", comment: ["Name of an approval mode"] });
    case "acceptEdits":
      return l10n.t({ message: "Auto-edit", comment: ["Name of an approval mode"] });
    case "auto":
      return l10n.t({ message: "Auto (Pi native)", comment: ["Name of an approval mode"] });
    case "plan":
      return l10n.t({ message: "Plan", comment: ["Name of an approval mode"] });
  }
}

/** One-line explanation shown under the mode's name in the picker. */
export function modeDescription(mode: PermissionMode): string {
  switch (mode) {
    case "ask":
      return l10n.t("Confirm edits (with a diff), shell commands and other tools that change things");
    case "acceptEdits":
      return l10n.t("Edits inside the workspace run without asking");
    case "auto":
      return l10n.t("Nothing asks: every tool runs without confirmation (Pi's native behavior)");
    case "plan":
      return l10n.t("Read-only: explore and propose a plan");
  }
}

export function modeIcon(mode: PermissionMode): string {
  switch (mode) {
    case "ask":
      return "shield";
    case "acceptEdits":
      return "edit";
    case "auto":
      return "warning";
    case "plan":
      return "checklist";
  }
}

/** What the approval asks to do, as a short heading ("Edit file", "Run command"). */
export function approvalKindLabel(approval: Pick<ApprovalVM, "kind" | "diff">): string {
  switch (approval.kind) {
    case "edit":
      return l10n.t("Edit file");
    case "write":
      return approval.diff?.isNew ? l10n.t("Create file") : l10n.t("Write file");
    case "bash":
      return l10n.t("Run command");
    case "webFetch":
      return l10n.t("Fetch URL");
    case "mcp":
      return l10n.t("MCP tool");
    case "tool":
      return l10n.t("Tool");
  }
}

export function approvalKindIcon(kind: ApprovalKind): string {
  switch (kind) {
    case "edit":
      return "edit";
    case "write":
      return "new-file";
    case "bash":
      return "terminal";
    case "webFetch":
      return "globe";
    case "mcp":
      return "plug";
    case "tool":
      return "tools";
  }
}

/** Why the policy asked. */
export function reasonLabel(reason: ApprovalReason): string {
  switch (reason) {
    case "mode":
      return l10n.t("The current mode asks for this");
    case "outsideWorkspace":
      return l10n.t("Outside the workspace");
    case "protectedPath":
      return l10n.t("Protected path");
    case "shellSyntax":
      return l10n.t("Shell syntax (chaining, pipes or redirection)");
    case "destructiveHint":
      return l10n.t("The tool says it may be destructive");
    case "unknownTool":
      return l10n.t("Unknown tool");
    case "modelBuiltUrl":
      return l10n.t("URL written by the model");
    case "privateAddress":
      return l10n.t("Private network address");
    case "untrustedWorkspace":
      return l10n.t("Untrusted workspace");
    case "linkedPath":
      return l10n.t("Leads elsewhere through a symbolic link");
    case "hiddenCharacters":
      return l10n.t("Invisible characters: what runs may differ from what you see");
    case "searchReach":
      return l10n.t("Searches files that hold secrets, or more files than can be checked");
    case "fetchLimit":
      return l10n.t("Many pages were already opened in this run");
    case "batchChange":
      return l10n.t("An earlier call in this message may still change the files this one uses");
  }
}

/** Reasons worth a warning tone (the rest are routine). */
export function isSeriousReason(reason: ApprovalReason): boolean {
  return reason !== "mode" && reason !== "unknownTool";
}

export function matchLabel(match: SuggestedRuleVM["match"]): string {
  switch (match) {
    case "any":
      return l10n.t("any call");
    case "exact":
      return l10n.t("exact match");
    case "prefix":
      return l10n.t("prefix match");
    case "glob":
      return l10n.t("glob pattern");
    case "host":
      return l10n.t("host match");
  }
}

/** Label of the `2` button for the selected rule. */
export function allowRuleLabel(scope: SuggestedRuleVM["scope"]): string {
  switch (scope) {
    case "session":
      return l10n.t("Allow for this session");
    case "workspace":
      return l10n.t("Always allow in this workspace");
  }
}

/** The line under the buttons that shows exactly which rule `2` adds. */
export function ruleScopeLabel(scope: SuggestedRuleVM["scope"]): string {
  switch (scope) {
    case "session":
      return l10n.t("Adds the session rule");
    case "workspace":
      return l10n.t("Adds the workspace rule");
  }
}

/** Where a rule applies, in the rule picker ("glob pattern · this session"). */
export function ruleScopeName(scope: SuggestedRuleVM["scope"]): string {
  switch (scope) {
    case "session":
      return l10n.t("this session");
    case "workspace":
      return l10n.t("this workspace");
  }
}

/** "Apply to all 3 pending edits". `count` includes the shown approval. */
export function similarLabel(kind: ApprovalKind, count: number): string {
  switch (kind) {
    case "edit":
      return l10n.t("Apply to all {0} pending edits", count);
    case "write":
      return l10n.t("Apply to all {0} pending file writes", count);
    case "bash":
      return l10n.t("Apply to all {0} pending commands", count);
    case "webFetch":
      return l10n.t("Apply to all {0} pending fetches", count);
    case "mcp":
      return l10n.t("Apply to all {0} pending MCP calls", count);
    case "tool":
      return l10n.t("Apply to all {0} pending tool calls", count);
  }
}

/** "3 commands": the simple commands of a shell line (`a && b | c`). */
export function commandCountLabel(count: number, format: Pick<Formatters, "integer">): string {
  return count === 1 ? l10n.t("1 command") : l10n.t("{0} commands", format.integer(count));
}

/** The marker that stands for a run of blank lines in a command. */
export function blankLinesLabel(count: number, format: Pick<Formatters, "integer">): string {
  return l10n.t("⋯ {0} empty lines ⋯", format.integer(count));
}
