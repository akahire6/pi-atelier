// Localization setup. This module only *configures* `@vscode/l10n`; it does not wrap or re-export it.
//
// Components localize with exactly this shape (the extractor follows the import, not the name):
//
//   import * as l10n from "@vscode/l10n";
//   l10n.t("Stop the agent");
//   l10n.t("{0} tool calls", count);
//
// See docs/design/webview.md §13 and src/webview/README.md.

import type { InitPayload } from "@shared/protocol/messages";
import * as l10n from "@vscode/l10n";

/**
 * Loads the string bundle and sets `<html lang>`. Call once before the first render.
 * A null bundle means English: an empty bundle is configured so `l10n.t` returns the source text (this also
 * resets a bundle configured earlier, which only the harness's locale switch does).
 */
export function configureLocalization(init: Pick<InitPayload, "l10n" | "locale">, doc: Document = document): void {
  l10n.config({ contents: init.l10n ?? {} });
  doc.documentElement.lang = init.locale || "en";
}
