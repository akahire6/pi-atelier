// Counted nouns ("1 match", "3 matches") with English plurals and locale-grouped numbers ("1,480 files"). One literal
// `l10n.t` per form so the extractor sees every string (design §13). Japanese needs no plural, but each form still
// gets its own translation.

import * as l10n from "@vscode/l10n";
import type { Formatters } from "./format";

type Format = Pick<Formatters, "integer">;

export function matchCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 match") : l10n.t("{0} matches", format.integer(count));
}

export function fileCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 file") : l10n.t("{0} files", format.integer(count));
}

export function entryCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 entry") : l10n.t("{0} entries", format.integer(count));
}

export function resultCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 result") : l10n.t("{0} results", format.integer(count));
}

export function lineCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 line") : l10n.t("{0} lines", format.integer(count));
}

export function hunkCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 hunk") : l10n.t("{0} hunks", format.integer(count));
}

export function itemCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 item") : l10n.t("{0} items", format.integer(count));
}

export function keyCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 key") : l10n.t("{0} keys", format.integer(count));
}

export function characterCount(count: number, format: Format): string {
  return count === 1 ? l10n.t("1 character") : l10n.t("{0} characters", format.integer(count));
}
