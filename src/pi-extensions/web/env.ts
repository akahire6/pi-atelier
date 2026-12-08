// What the host hands the web extension, read once per process.
//
// The host passes the API key of the active provider as `PIA_<PROVIDER>_API_KEY` and the SearXNG base URL as
// `PIA_SEARXNG_URL` in its one-time secrets file (../common/secretsFile.ts), NOT in the environment: Pi's
// original environment block stays readable by its children (`ps eww $PPID`, `/proc/$PPID/environ`) whatever
// `process.env` says. The non-secret settings travel as JSON in the environment variable `PIA_WEB_CONFIG`
// (`WEB_ENV`, `WEB_CONFIG_ENV`). The same `PIA_*` names in the environment are still accepted (tests, manual
// runs). Every `PIA_*` variable is deleted from `process.env` right after it is read, so the `bash` tool's
// child processes (which inherit `process.env` at spawn time) do not inherit it. The values are kept on
// `globalThis` under a registered symbol, which survives Pi's `/reload` (a reload re-imports this module but
// keeps the process).
//
// The conventional names (`BRAVE_API_KEY`, …) are read as a fallback but are NOT deleted: they come from
// the user's own environment, and other components (for example the Brave MCP preset, which references
// `${BRAVE_API_KEY}`) may rely on them.
//
// `PIA_WEB_CONFIG` may carry two fields beyond `WebRuntimeConfig`, parsed here only:
//   enabled    false: register no tools at all (`piAtelier.web.enabled`). Default true.
//   endpoints  base URL overrides for brave / tavily / exa (tests point them at a fake server).

import {
  decodeWebRuntimeConfig,
  WEB_CONFIG_ENV,
  WEB_ENV,
  WEB_PROVIDERS,
  type WebProviderId,
  type WebRuntimeConfig,
} from "@shared/web";
import { takeHandedOver } from "../common/secretsFile";

export type KeyedProviderId = Exclude<WebProviderId, "searxng">;
export const KEYED_PROVIDERS: readonly KeyedProviderId[] = ["brave", "tavily", "exa"];

export interface WebEnvironment {
  enabled: boolean;
  config: WebRuntimeConfig;
  /** API keys found for each provider (host variable first, then the conventional name). */
  keys: Partial<Record<KeyedProviderId, string>>;
  /** SearXNG base URL, without a trailing slash. */
  searxngUrl?: string;
  /** Base URL overrides (tests only). */
  endpoints: Partial<Record<KeyedProviderId, string>>;
}

type Env = Record<string, string | undefined>;

const STATE_KEY = Symbol.for("pi-atelier.web.env.v1");

/** Every variable this extension owns and removes from the environment. */
export const OWNED_ENV_VARS: readonly string[] = [...WEB_PROVIDERS.map((id) => WEB_ENV[id].primary), WEB_CONFIG_ENV];

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function httpBase(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** `false` in the published build (esbuild `define` with `--production`); undefined in tests and dev builds. */
declare const PIA_TEST_HOOKS: boolean | undefined;

function parseExtras(raw: string | undefined): Pick<WebEnvironment, "enabled" | "endpoints"> {
  const extras: Pick<WebEnvironment, "enabled" | "endpoints"> = { enabled: true, endpoints: {} };
  if (!raw) return extras;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return extras;
  }
  if (typeof parsed !== "object" || parsed === null) return extras;
  const obj = parsed as Record<string, unknown>;
  if (obj.enabled === false) extras.enabled = false;
  // Base URL overrides exist for the tests' fake servers; the published build has none (security audit C-7). Keep
  // them inside this block: esbuild drops it from the production build, while code after an early return stayed in
  // the bundle, unreachable (scripts/check-vsix.mjs checks).
  if (typeof PIA_TEST_HOOKS === "undefined" || PIA_TEST_HOOKS) {
    const endpoints = obj.endpoints;
    if (typeof endpoints === "object" && endpoints !== null) {
      for (const id of KEYED_PROVIDERS) {
        const base = httpBase((endpoints as Record<string, unknown>)[id]);
        if (base) extras.endpoints[id] = base;
      }
    }
  }
  return extras;
}

/**
 * Reads the variables — the host's from the secrets file (`handed`) first, else from `env` — and deletes the
 * ones this extension owns from `env`. Pure apart from that deletion.
 */
export function parseWebEnvironment(env: Env, handed: Env = {}): WebEnvironment {
  const host = (name: string) => nonEmpty(handed[name]) ?? nonEmpty(env[name]);
  const rawConfig = handed[WEB_CONFIG_ENV] ?? env[WEB_CONFIG_ENV];
  const keys: Partial<Record<KeyedProviderId, string>> = {};
  for (const id of KEYED_PROVIDERS) {
    const value = host(WEB_ENV[id].primary) ?? nonEmpty(env[WEB_ENV[id].fallback]);
    if (value) keys[id] = value;
  }
  const searxngUrl = httpBase(host(WEB_ENV.searxng.primary) ?? nonEmpty(env[WEB_ENV.searxng.fallback]));
  for (const name of OWNED_ENV_VARS) delete env[name];
  return {
    ...parseExtras(rawConfig),
    config: decodeWebRuntimeConfig(rawConfig),
    keys,
    ...(searxngUrl ? { searxngUrl } : {}),
  };
}

/**
 * The web environment of this process. The first call reads (and scrubs) `env`; later calls, including
 * those after a Pi reload, return the stored values. If the host variables appear again (they should not),
 * they are read and scrubbed again.
 */
export function readWebEnvironment(env: Env = process.env, slot: object = globalThis): WebEnvironment {
  const store = slot as Record<symbol, WebEnvironment | undefined>;
  const existing = store[STATE_KEY];
  const handed = takeHandedOver(OWNED_ENV_VARS, env, slot);
  const hostSetSomething = OWNED_ENV_VARS.some((name) => env[name] !== undefined || handed[name] !== undefined);
  if (existing && !hostSetSomething) return existing;
  const fresh = parseWebEnvironment(env, handed);
  Object.defineProperty(slot, STATE_KEY, { value: fresh, configurable: true, enumerable: false, writable: true });
  return fresh;
}

/** Test helper: forget the stored environment. */
export function resetWebEnvironmentForTests(slot: object = globalThis): void {
  delete (slot as Record<symbol, unknown>)[STATE_KEY];
}
