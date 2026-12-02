// `piAtelier.web.*` settings mapped to `WebSettings`, with validation. No `vscode` import: the adapter
// passes a getter for the `piAtelier` section.

import { NS } from "@shared/identity";
import {
  type BraveMode,
  DEFAULT_WEB_SETTINGS,
  type LocalFetchPolicy,
  WEB_PROVIDERS,
  type WebProviderId,
  type WebSettings,
} from "@shared/web";

/** Reads one key relative to the `piAtelier` section, e.g. `web.provider`. */
export type ConfigGet = (key: string) => unknown;

export const WEB_SETTINGS_SECTION = `${NS}.web`;

export const WEB_SETTING_KEYS = {
  enabled: "web.enabled",
  provider: "web.provider",
  braveMode: "web.braveMode",
  searxngUrl: "web.searxngUrl",
  allowLocalFetch: "web.allowLocalFetch",
  allowedDomains: "web.allowedDomains",
} as const;

/** An http(s) URL without a trailing slash, or undefined. */
export function normalizeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** Lower-cased host names with at least one dot; a URL is reduced to its host, anything else is dropped. */
export function normalizeDomains(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    let host = entry.trim().toLowerCase();
    if (host === "") continue;
    if (host.includes("://")) host = normalizeHttpUrl(host) ? new URL(host).hostname : "";
    host = host.replace(/^\*\./, "").replace(/\.$/, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) out.add(host);
  }
  return [...out];
}

/**
 * Current web settings. `getSensitive` reads `allowLocalFetch`, `allowedDomains` and `searxngUrl`; pass a
 * user-level-only getter in an untrusted workspace so that the repository cannot widen what may be fetched.
 */
export function readWebSettings(get: ConfigGet, getSensitive: ConfigGet = get): WebSettings {
  const provider = get(WEB_SETTING_KEYS.provider);
  const braveMode = get(WEB_SETTING_KEYS.braveMode);
  const local = getSensitive(WEB_SETTING_KEYS.allowLocalFetch);
  const searxngUrl = normalizeHttpUrl(getSensitive(WEB_SETTING_KEYS.searxngUrl));
  return {
    enabled: get(WEB_SETTING_KEYS.enabled) !== false,
    provider: (WEB_PROVIDERS as readonly unknown[]).includes(provider)
      ? (provider as WebProviderId)
      : DEFAULT_WEB_SETTINGS.provider,
    braveMode:
      braveMode === "llm-context" || braveMode === "web" ? (braveMode as BraveMode) : DEFAULT_WEB_SETTINGS.braveMode,
    ...(searxngUrl ? { searxngUrl } : {}),
    allowLocalFetch:
      local === "ask" || local === "always" || local === "never"
        ? (local as LocalFetchPolicy)
        : DEFAULT_WEB_SETTINGS.allowLocalFetch,
    allowedDomains: normalizeDomains(getSensitive(WEB_SETTING_KEYS.allowedDomains)),
  };
}
