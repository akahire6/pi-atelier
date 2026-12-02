// Locale and theme plumbing shared by the settings harness and gallery pages (development tools, not localized).

import type { ThemeKind } from "@shared/protocol/messages";
import { pseudoBundle } from "../../harness/l10n";
import { configureLocalization } from "../../platform/l10n";
import ja from "../l10n.ja.json";

export type Locale = "en" | "ja" | "pseudo";

export const THEME_KINDS: readonly ThemeKind[] = ["dark", "light", "hcDark", "hcLight"];

/** Configures `@vscode/l10n` for the whole page (it is global). The `ja` bundle is this view's fragment. */
export function applyLocale(locale: Locale): void {
  configureLocalization({
    locale: locale === "pseudo" ? "en" : locale,
    l10n: locale === "ja" ? (ja as Record<string, string>) : locale === "pseudo" ? pseudoBundle() : null,
  });
}

export function readQuery<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const value = new URLSearchParams(location.search).get(name);
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function writeQuery(values: Record<string, string>): void {
  const q = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(values)) q.set(key, value);
  history.replaceState(null, "", `${location.pathname}?${q.toString()}`);
}
