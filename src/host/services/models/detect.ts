// Which endpoints to probe, and how the results look in the settings UI (docs/design/services.md §3.1).
//
// Public API
//   DEFAULT_LOCAL_PORTS                       8080, 9931, 11434, 1234, 8000 on 127.0.0.1
//   normalizeEndpoint(value)                  "host:port", "http://host:port/v1", … → "http://host:port"
//   ollamaHostOrigin(value) / llamaBaseUrlOrigin(value)
//   isLocalNetworkHost(hostname)              loopback, private IPs, single-label and .local/.lan/.internal names
//   candidateEndpoints(input)                 deduplicated ProbeTarget list (user > models.json > env > defaults)
//   toEndpointVM(outcome, context)            ProbeOutcome → EndpointVM
//   detectEndpoints(targets, deps)            probe + classify + EndpointVM[]
//
// Ports for SSH tunnels and other personal setups come from `piAtelier.local.endpoints`; nothing personal is
// baked in. Cloud providers in models.json are not probed: only providers whose base URL is on this machine or
// on the local network.
// No `vscode` import.

import { endpointKey, findProvidersByEndpoint, isLoopbackHostname, type ModelsJson, originOf } from "@shared/models";
import type { EndpointStatus, EndpointVM } from "@shared/protocol/settings";
import { isPrivateAddress } from "@shared/web";
import { type ProbeEndpointsOptions, type ProbeOutcome, type ProbeTarget, probeEndpoints } from "./probe";

export const DEFAULT_LOCAL_PORTS: readonly number[] = Object.freeze([8080, 9931, 11434, 1234, 8000]);
const OLLAMA_DEFAULT_PORT = 11434;

/** `http://host:port` for a user-typed endpoint. Undefined when it cannot be an HTTP endpoint. */
export function normalizeEndpoint(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return originOf(withScheme);
}

/**
 * `OLLAMA_HOST` as Ollama reads it: `host`, `host:port`, `:port` or a URL; `0.0.0.0` (listen everywhere)
 * means this machine; the port defaults to 11434.
 */
export function ollamaHostOrigin(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  let text = value.trim();
  if (text.startsWith(":")) text = `127.0.0.1${text}`;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
  if (!url.port && !/:\d+$/.test(url.host)) url.port = String(OLLAMA_DEFAULT_PORT);
  return `${url.protocol}//${url.host}`;
}

/** `LLAMA_BASE_URL` (Pi's built-in llama.cpp provider): a server URL, possibly ending in `/v1`. */
export function llamaBaseUrlOrigin(value: string | undefined): string | undefined {
  return value?.trim() ? normalizeEndpoint(value) : undefined;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LOCAL_SUFFIXES = [".local", ".lan", ".internal", ".home.arpa", ".localdomain"];

/** True for hosts that are on this machine or plausibly on the local network (never public cloud APIs). */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopbackHostname(hostname) || isLoopbackHostname(host)) return true;
  if (IPV4.test(host) || host.includes(":")) return isPrivateAddress(host);
  if (!host.includes(".")) return true;
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function hostOf(origin: string): string | undefined {
  try {
    return new URL(origin).hostname;
  } catch {
    return undefined;
  }
}

export interface CandidateInput {
  /** `piAtelier.local.endpoints`. */
  userEndpoints?: readonly string[];
  /** Parsed models.json; providers on the local network become candidates. */
  modelsJson?: ModelsJson;
  /** The Pi child's environment (`LLAMA_BASE_URL`, `OLLAMA_HOST`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Add 127.0.0.1 on the default ports. Default true. */
  includeDefaults?: boolean;
  /** Automatic (not user-initiated) scans are limited to loopback. */
  loopbackOnly?: boolean;
}

/** The endpoints to probe, deduplicated by server (`localhost` = `127.0.0.1`); the first source wins. */
export function candidateEndpoints(input: CandidateInput): ProbeTarget[] {
  const seen = new Set<string>();
  const out: ProbeTarget[] = [];
  const add = (origin: string | undefined, source: ProbeTarget["source"]) => {
    if (!origin) return;
    const key = endpointKey(origin);
    if (!key || seen.has(key)) return;
    const host = hostOf(origin);
    if (input.loopbackOnly && !(host && isLoopbackHostname(host))) return;
    seen.add(key);
    out.push({ origin, source });
  };

  for (const value of input.userEndpoints ?? []) add(normalizeEndpoint(value), "user");

  const providers = input.modelsJson?.providers;
  if (typeof providers === "object" && providers !== null) {
    for (const provider of Object.values(providers)) {
      if (typeof provider !== "object" || provider === null || typeof provider.baseUrl !== "string") continue;
      if (provider.api !== undefined && provider.api !== "openai-completions") continue;
      const origin = originOf(provider.baseUrl);
      const host = origin ? hostOf(origin) : undefined;
      if (origin && host && isLocalNetworkHost(host)) add(origin, "models-json");
    }
  }

  add(llamaBaseUrlOrigin(input.env?.LLAMA_BASE_URL), "environment");
  add(ollamaHostOrigin(input.env?.OLLAMA_HOST), "environment");

  if (input.includeDefaults ?? true) {
    for (const port of DEFAULT_LOCAL_PORTS) add(`http://127.0.0.1:${port}`, "default-port");
  }
  return out;
}

export interface EndpointContext {
  hasKey: boolean;
  modelsJson?: ModelsJson;
}

export function toEndpointVM(outcome: ProbeOutcome, context: EndpointContext): EndpointVM {
  const { classification } = outcome;
  const status: EndpointStatus = classification.status;
  const vm: EndpointVM = {
    origin: outcome.target.origin,
    source: outcome.target.source,
    status,
    models: classification.status === "ok" ? classification.models : [],
    warnings: classification.status === "ok" ? classification.warnings : [],
    hasKey: context.hasKey,
    existingProviderIds: context.modelsJson ? findProvidersByEndpoint(context.modelsJson, outcome.target.origin) : [],
    probedAt: outcome.probedAt,
  };
  if (classification.status === "ok") {
    vm.kind = classification.kind;
    vm.router = classification.router;
  }
  return vm;
}

export interface DetectDeps extends ProbeEndpointsOptions {
  /** A key for this origin is stored in SecretStorage. */
  hasKey?: (origin: string) => boolean;
  modelsJson?: ModelsJson;
}

/** Probes `targets` and returns them as the settings UI shows them, in the same order. */
export async function detectEndpoints(targets: readonly ProbeTarget[], deps: DetectDeps = {}): Promise<EndpointVM[]> {
  const outcomes = await probeEndpoints(targets, deps);
  return outcomes.map((outcome) => {
    const context: EndpointContext = { hasKey: deps.hasKey?.(outcome.target.origin) ?? false };
    if (deps.modelsJson) context.modelsJson = deps.modelsJson;
    return toEndpointVM(outcome, context);
  });
}

/** Sort for display: model servers first, then endpoints that need a key, then the rest. */
export function sortEndpoints(endpoints: readonly EndpointVM[]): EndpointVM[] {
  const rank: Record<EndpointStatus, number> = { ok: 0, "needs-key": 1, probing: 2, "not-model-server": 3, absent: 4 };
  return [...endpoints].sort((a, b) => rank[a.status] - rank[b.status]);
}
