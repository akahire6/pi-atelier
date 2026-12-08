// Localized names for the composer's codes. One literal `l10n.t` per case so the extractor finds every string
// (design §13). Raw data (paths, model names, command names) is never translated.

import type { ThinkingLevel } from "@shared/protocol/common";
import type { AttachmentKind, MentionItemVM, ModelVM, SlashCommandVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";

export function thinkingLevelLabel(level: ThinkingLevel): string {
  switch (level) {
    case "off":
      return l10n.t({ message: "Off", comment: ["Thinking level"] });
    case "minimal":
      return l10n.t({ message: "Minimal", comment: ["Thinking level"] });
    case "low":
      return l10n.t({ message: "Low", comment: ["Thinking level"] });
    case "medium":
      return l10n.t({ message: "Medium", comment: ["Thinking level"] });
    case "high":
      return l10n.t({ message: "High", comment: ["Thinking level"] });
    case "xhigh":
      return l10n.t({ message: "Extra high", comment: ["Thinking level"] });
    case "max":
      return l10n.t({ message: "Max", comment: ["Thinking level"] });
  }
}

/**
 * Descriptions of the commands Pi Atelier implements (`source: "builtin"`). The host leaves them to the webview so
 * they can be localized by name; anything unknown falls back to the description the host sent.
 */
export function commandDescription(command: SlashCommandVM): string | undefined {
  if (command.source !== "builtin") return command.description;
  switch (command.name) {
    case "compact":
      return l10n.t("Summarize older messages to free up context");
    case "model":
      return l10n.t("Choose the model");
    case "thinking":
      return l10n.t("Choose the thinking level");
    case "mode":
      return l10n.t("Choose the approval mode");
    case "name":
      return l10n.t("Rename this session");
    case "copy":
      return l10n.t("Copy the last answer");
    case "export":
      return l10n.t("Export the session as HTML");
    case "new":
      return l10n.t("Start a new session");
    case "resume":
      return l10n.t("Resume an earlier session");
    case "session":
      return l10n.t("Show details of this session");
    case "tree":
      return l10n.t("Show the session tree");
    case "fork":
      return l10n.t("Start a new session from an earlier message");
    case "clone":
      return l10n.t("Duplicate this session");
    case "rewind":
      return l10n.t("Go back to an earlier message");
    case "context":
      return l10n.t("Show what is in the context");
    case "reload":
      return l10n.t("Reload Pi's extensions, prompts and skills");
    default:
      return command.description;
  }
}

export function commandSourceLabel(source: SlashCommandVM["source"]): string {
  switch (source) {
    case "builtin":
      return l10n.t({ message: "Built-in", comment: ["Source of a slash command: implemented by Pi Atelier"] });
    case "extension":
      return l10n.t({ message: "Extension", comment: ["Source of a slash command: a Pi extension"] });
    case "prompt":
      return l10n.t({ message: "Prompt", comment: ["Source of a slash command: a Pi prompt template"] });
    case "skill":
      return l10n.t({ message: "Skill", comment: ["Source of a slash command: a Pi skill"] });
  }
}

export function commandScopeLabel(scope: NonNullable<SlashCommandVM["scope"]>): string {
  switch (scope) {
    case "user":
      return l10n.t({ message: "User", comment: ["Where a slash command was loaded from: the user's Pi folder"] });
    case "project":
      return l10n.t({
        message: "Project",
        comment: ["Where a slash command was loaded from: the project's .pi folder"],
      });
    case "temporary":
      return l10n.t({ message: "Temporary", comment: ["Where a slash command was loaded from: this run only"] });
  }
}

/** What the `@` popup calls an item: the host names files and symbols (raw paths); the special items are named here. */
export function mentionLabel(item: MentionItemVM): string {
  switch (item.kind) {
    case "selection":
      return l10n.t("Selection");
    case "diagnostics":
      return l10n.t("Problems");
    case "terminal":
      return l10n.t("Terminal");
    default:
      return item.label;
  }
}

export function attachmentIcon(kind: AttachmentKind | MentionItemVM["kind"]): string {
  switch (kind) {
    case "file":
      return "file";
    case "folder":
      return "folder";
    case "selection":
      return "list-selection";
    case "diagnostics":
      return "issues";
    case "image":
      return "file-media";
    case "terminal":
      return "terminal";
    case "symbol":
      return "symbol-misc";
  }
}

export function healthLabel(health: ModelVM["health"]): string {
  switch (health) {
    case "ok":
      return l10n.t("The model server is responding");
    case "down":
      return l10n.t("The model server is not responding");
    case "loading":
      return l10n.t("The model is loading");
    case "authFailed":
      return l10n.t("The model server rejected the credentials");
    case "unknown":
      return l10n.t("Model server status unknown");
  }
}
