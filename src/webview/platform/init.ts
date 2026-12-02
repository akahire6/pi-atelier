// Reads the `InitPayload` the host embeds in the page (see `serializeInit` in @shared/protocol/messages).
// It is available synchronously, so localization and theme are configured before the first render.

import { PRODUCT_NAME } from "@shared/identity";
import { DEFAULT_UI_CONFIG, INIT_ELEMENT_ID, type InitPayload, type ThemeKind } from "@shared/protocol/messages";
import { UI_SCHEMA } from "@shared/protocol/viewmodel";

const THEME_KINDS: readonly ThemeKind[] = ["light", "dark", "hcDark", "hcLight"];

/** The payload used when the page has none (opened outside VS Code) or it cannot be parsed. */
export function defaultInitPayload(overrides: Partial<InitPayload> = {}): InitPayload {
  return {
    schema: UI_SCHEMA,
    view: "chat",
    location: "sidebar",
    locale: "en",
    l10n: null,
    config: { ...DEFAULT_UI_CONFIG },
    theme: "dark",
    platform: "mac",
    productName: PRODUCT_NAME,
    extensionVersion: "0.0.0",
    ...overrides,
  };
}

/**
 * Normalizes an untrusted init payload: unknown or missing fields fall back to defaults, and `config` is completed
 * with `DEFAULT_UI_CONFIG` so the webview keeps working when the host is older than the webview.
 */
export function normalizeInitPayload(raw: unknown): InitPayload {
  const base = defaultInitPayload();
  if (raw === null || typeof raw !== "object") return base;
  const input = raw as Partial<Record<keyof InitPayload, unknown>>;
  const config = input.config !== null && typeof input.config === "object" ? input.config : {};
  const l10n = input.l10n !== null && typeof input.l10n === "object" ? (input.l10n as Record<string, string>) : null;
  return {
    schema: UI_SCHEMA,
    view: input.view === "settings" ? "settings" : "chat",
    location: input.location === "editor" ? "editor" : "sidebar",
    locale: typeof input.locale === "string" && input.locale.length > 0 ? input.locale : base.locale,
    l10n,
    config: { ...DEFAULT_UI_CONFIG, ...(config as Partial<InitPayload["config"]>) },
    theme: THEME_KINDS.includes(input.theme as ThemeKind) ? (input.theme as ThemeKind) : base.theme,
    platform: input.platform === "windows" || input.platform === "linux" ? input.platform : "mac",
    productName: typeof input.productName === "string" ? input.productName : base.productName,
    extensionVersion: typeof input.extensionVersion === "string" ? input.extensionVersion : base.extensionVersion,
  };
}

/** Reads and normalizes the payload from `<script id="pia-init" type="application/json">`. */
export function readInitPayload(doc: Document = document): InitPayload {
  const element = doc.getElementById(INIT_ELEMENT_ID);
  if (!element?.textContent) return defaultInitPayload();
  try {
    return normalizeInitPayload(JSON.parse(element.textContent));
  } catch {
    return defaultInitPayload();
  }
}
