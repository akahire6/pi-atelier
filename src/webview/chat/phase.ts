// Localized names for run phases (design §10). One literal `l10n.t` per case so the extractor sees them.

import type { RunPhase } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";

export function phaseLabel(phase: RunPhase): string {
  switch (phase) {
    case "idle":
      return l10n.t("Ready");
    case "connecting":
      return l10n.t("Connecting");
    case "promptEval":
      return l10n.t("Evaluating prompt");
    case "thinking":
      return l10n.t("Thinking");
    case "generating":
      return l10n.t("Generating");
    case "tool":
      return l10n.t("Running tool");
    case "awaitingApproval":
      return l10n.t("Waiting for you");
    case "compacting":
      return l10n.t("Compacting");
    case "retryWait":
      return l10n.t("Retrying");
  }
}

/** Codicon for a phase in the footer. */
export function phaseIcon(phase: RunPhase): string {
  switch (phase) {
    case "idle":
      return "circle-small";
    case "awaitingApproval":
      return "bell";
    case "retryWait":
      return "sync";
    case "thinking":
      return "lightbulb";
    case "tool":
      return "tools";
    default:
      return "loading";
  }
}
