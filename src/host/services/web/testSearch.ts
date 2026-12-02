// One real search against the configured provider, for `piAtelier.testWebSearch` and the settings view.
//
// The host may not import the Pi extension's provider code (layering), so this is a deliberately minimal
// client: the same endpoints and auth headers as src/pi-extensions/web/providers.ts, one result, no retries.
// The outcome is a code, never a sentence (the caller localizes it) and never contains the key.

import type { WebTestResult } from "@shared/protocol/settings";
import type { BraveMode, WebProviderId } from "@shared/web";

export const DEFAULT_SEARCH_ENDPOINTS = {
  brave: "https://api.search.brave.com",
  tavily: "https://api.tavily.com",
  exa: "https://api.exa.ai",
} as const;

export const TEST_QUERY = "hello world";

/** Outcome codes in `WebTestResult.message` when the test failed. `http-<status>` for other statuses. */
export type WebTestFailure =
  | "no-key"
  | "no-searxng-url"
  | "unauthorized"
  | "rate-limited"
  | "searxng-json-disabled"
  | "timeout"
  | "network"
  | "bad-response"
  | `http-${number}`;

export interface WebTestConfig {
  provider: WebProviderId;
  braveMode: BraveMode;
  apiKey?: string;
  searxngUrl?: string;
}

export interface WebTestOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Endpoint overrides (tests point them at the fake server). */
  endpoints?: Partial<Record<"brave" | "tavily" | "exa", string>>;
}

interface Spec {
  url: string;
  init: RequestInit;
  count(body: unknown): number | undefined;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function length(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function buildSpec(config: WebTestConfig, options: WebTestOptions): Spec | WebTestFailure {
  const json = { Accept: "application/json" };
  const endpoint = (id: "brave" | "tavily" | "exa") =>
    trimSlash(options.endpoints?.[id] ?? DEFAULT_SEARCH_ENDPOINTS[id]);
  switch (config.provider) {
    case "brave": {
      if (!config.apiKey) return "no-key";
      const llm = config.braveMode === "llm-context";
      const params = new URLSearchParams({ q: TEST_QUERY, count: "1" });
      if (llm) params.set("maximum_number_of_tokens", "1024");
      return {
        url: `${endpoint("brave")}/res/v1/${llm ? "llm/context" : "web/search"}?${params.toString()}`,
        init: { method: "GET", headers: { ...json, "X-Subscription-Token": config.apiKey } },
        count: (body) =>
          llm ? length(field(field(body, "grounding"), "generic")) : length(field(field(body, "web"), "results")),
      };
    }
    case "tavily":
      if (!config.apiKey) return "no-key";
      return {
        url: `${endpoint("tavily")}/search`,
        init: {
          method: "POST",
          headers: { ...json, "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
          body: JSON.stringify({ query: TEST_QUERY, search_depth: "basic", max_results: 1 }),
        },
        count: (body) => length(field(body, "results")),
      };
    case "exa":
      if (!config.apiKey) return "no-key";
      return {
        url: `${endpoint("exa")}/search`,
        init: {
          method: "POST",
          headers: { ...json, "Content-Type": "application/json", "x-api-key": config.apiKey },
          body: JSON.stringify({ query: TEST_QUERY, numResults: 1 }),
        },
        count: (body) => length(field(body, "results")),
      };
    case "searxng": {
      if (!config.searxngUrl) return "no-searxng-url";
      const params = new URLSearchParams({ q: TEST_QUERY, format: "json" });
      return {
        url: `${trimSlash(config.searxngUrl)}/search?${params.toString()}`,
        init: { method: "GET", headers: json },
        count: (body) => length(field(body, "results")),
      };
    }
  }
}

function failureFor(provider: WebProviderId, status: number): WebTestFailure {
  if (status === 429) return "rate-limited";
  if (status === 403 && provider === "searxng") return "searxng-json-disabled";
  if (status === 401 || status === 403) return "unauthorized";
  return `http-${status}`;
}

/** Runs the test search. Never throws. */
export async function runWebSearchTest(config: WebTestConfig, options: WebTestOptions = {}): Promise<WebTestResult> {
  const now = options.now ?? Date.now;
  const started = now();
  const done = (fields: Partial<WebTestResult>): WebTestResult => ({
    provider: config.provider,
    state: "failed",
    at: now(),
    ...fields,
  });

  const spec = buildSpec(config, options);
  if (typeof spec === "string") return done({ message: spec });

  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  let response: Response;
  let text: string;
  try {
    response = await (options.fetch ?? fetch)(spec.url, { ...spec.init, signal: timeout });
    text = await response.text();
  } catch {
    return done({ message: timeout.aborted ? "timeout" : "network", latencyMs: now() - started });
  }
  const latencyMs = now() - started;
  if (!response.ok) return done({ message: failureFor(config.provider, response.status), latencyMs });
  let count: number | undefined;
  try {
    count = spec.count(JSON.parse(text));
  } catch {
    count = undefined;
  }
  if (count === undefined) return done({ message: "bad-response", latencyMs });
  return done({ state: "ok", latencyMs, resultCount: count });
}
