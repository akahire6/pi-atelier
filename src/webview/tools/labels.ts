// Localized labels and icons for tool cards. One literal `l10n.t` per case so the extractor sees every string.

import type { ToolKind } from "@shared/protocol/common";
import type { DeniedVM, DiffVM, ToolCallVM, ToolPhase } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { entryCount, type Formatters, fileCount, hunkCount, lineCount, matchCount, resultCount } from "../platform";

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

/** Short name of a diff the webview cannot show line by line. */
export function opaqueDiffLabel(opaque: NonNullable<DiffVM["opaque"]>): string {
  switch (opaque) {
    case "binary":
      return l10n.t("binary file");
    case "tooLarge":
      return l10n.t("too large to show");
  }
}

/** A diff in a few words: `+12 −3 · 2 hunks`, or `binary file`. */
export function diffSummaryText(diff: DiffVM, format: Pick<Formatters, "integer">): string {
  const parts: string[] = [];
  if (diff.opaque) parts.push(opaqueDiffLabel(diff.opaque));
  else if (diff.added > 0 || diff.removed > 0)
    parts.push(diff.removed === 0 ? `+${diff.added}` : `+${diff.added} −${diff.removed}`);
  const hunks = diff.hunks.length + (diff.omittedHunks ?? 0);
  if (hunks > 0) parts.push(hunkCount(hunks, format));
  return parts.join(" · ");
}

/** The script of a codemode call: the host's code preview, or the raw argument while it streams. */
export function codemodeScript(call: ToolCallVM): string | undefined {
  if (call.preview?.t === "code") return call.preview.text;
  const args = call.args;
  if (typeof args !== "object" || args === null) return undefined;
  const record = args as Record<string, unknown>;
  const script = record.script ?? record.code ?? record.source;
  return typeof script === "string" ? script : undefined;
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * The card header's secondary detail (design §7.3). Counts come from the result's facts (`result.meta`) and are
 * written here, in the user's language; anything else is the host's raw `meta` (a path, a line range, `+12 −3`).
 */
export function headerMeta(call: ToolCallVM, format: Pick<Formatters, "integer">): string | undefined {
  const facts = call.result?.meta;
  switch (call.kind) {
    case "bash":
      if (facts?.exitCode !== undefined && facts.exitCode !== 0) return l10n.t("exit {0}", facts.exitCode);
      break;
    case "grep":
      if (facts?.matches !== undefined) return matchCount(facts.matches, format);
      break;
    case "find":
      if (facts?.files !== undefined) return fileCount(facts.files, format);
      break;
    case "ls":
      if (facts?.files !== undefined) return entryCount(facts.files, format);
      break;
    case "webSearch":
      if (facts?.results !== undefined) return resultCount(facts.results, format);
      break;
    case "webFetch":
      if (facts?.page !== undefined && facts.pages !== undefined)
        return l10n.t("page {0}/{1}", facts.page, facts.pages);
      break;
    case "codemode": {
      const script = codemodeScript(call);
      if (script !== undefined && script !== "") return lineCount(countLines(script), format);
      break;
    }
    case "edit":
    case "write":
      if (call.preview?.t === "diff" && call.preview.diff.opaque) return opaqueDiffLabel(call.preview.diff.opaque);
      break;
    default:
      break;
  }
  return call.meta;
}
