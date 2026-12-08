// Search providers: request construction, HTTP with retries, and response mapping.
//
// No Pi imports: this module only needs `fetch`. Endpoints and fields follow docs/design/services.md 5.3:
//   Brave        GET  /res/v1/web/search    X-Subscription-Token   q, count, freshness  -> web.results[]
//   Brave LLM    GET  /res/v1/llm/context   X-Subscription-Token   maximum_number_of_tokens -> grounding.generic[]
//   Tavily       POST /search               Authorization: Bearer  search_depth basic, max_results, time_range
//   Exa          POST /search               x-api-key              numResults, contents.highlights
//   SearXNG      GET  {base}/search?format=json                    pageno, time_range (403 = JSON disabled)
// Retries happen only on 429 and 5xx, with exponential backoff that honors `Retry-After`. Redirects are followed
// only within the endpoint's origin, so the key never reaches another host (`fetchSameOrigin`).

import { type BraveMode, WEB_LIMITS, type WebProviderId, type WebRecency, type WebSearchResultItem } from "@shared/web";
import { abortError, isAbortError, sleep, WebToolError } from "./errors";

export const DEFAULT_ENDPOINTS = {
  brave: "https://api.search.brave.com",
  tavily: "https://api.tavily.com",
  exa: "https://api.exa.ai",
} as const;

/** Brave LLM Context accepts 1024–32768 tokens. */
export const BRAVE_LLM_CONTEXT_TOKENS = { min: 1024, max: 32_768 } as const;

export interface ProviderSettings {
  provider: WebProviderId;
  braveMode: BraveMode;
  /** Required for Brave, Tavily and Exa. */
  apiKey?: string;
  /** The SearXNG instance, or an override of the provider's default endpoint. No trailing slash needed. */
  baseUrl?: string;
}

export interface SearchQuery {
  query: string;
  /** Already normalized to 1–10. */
  count: number;
  recency?: WebRecency;
  /** Token budget of the result list; sizes Brave LLM Context's `maximum_number_of_tokens`. */
  budgetTokens: number;
}

export interface HttpRequestSpec {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface SearchHttpOptions {
  fetch?: typeof fetch;
  /** Cancels the whole search (the tool call was aborted). */
  signal?: AbortSignal;
  /** Per attempt. Default `WEB_LIMITS.fetchTimeoutMs`. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default 2. */
  maxRetries?: number;
  /** First backoff delay. Default 500 ms. */
  baseDelayMs?: number;
  /** Upper bound of one backoff delay, including `Retry-After`. Default 4000 ms. */
  maxDelayMs?: number;
  /** Clock for Exa's `startPublishedDate`. */
  now?: () => number;
}

const BRAVE_FRESHNESS: Record<WebRecency, string> = { day: "pd", week: "pw", month: "pm", year: "py" };
const RECENCY_DAYS: Record<WebRecency, number> = { day: 1, week: 7, month: 31, year: 366 };

function base(settings: ProviderSettings, fallback: string): string {
  return (settings.baseUrl ?? fallback).replace(/\/+$/, "");
}

function requireKey(settings: ProviderSettings): string {
  if (!settings.apiKey) throw new WebToolError("no-api-key", { provider: settings.provider });
  return settings.apiKey;
}

/** The HTTP request for one search. Throws `no-api-key` / `no-searxng-url` when configuration is missing. */
export function buildSearchRequest(settings: ProviderSettings, query: SearchQuery, now = Date.now()): HttpRequestSpec {
  const json = { Accept: "application/json" };
  switch (settings.provider) {
    case "brave": {
      const token = requireKey(settings);
      const params = new URLSearchParams({ q: query.query, count: String(query.count) });
      if (query.recency) params.set("freshness", BRAVE_FRESHNESS[query.recency]);
      let path = "/res/v1/web/search";
      if (settings.braveMode === "llm-context") {
        path = "/res/v1/llm/context";
        const tokens = Math.min(
          BRAVE_LLM_CONTEXT_TOKENS.max,
          Math.max(BRAVE_LLM_CONTEXT_TOKENS.min, Math.floor(query.budgetTokens)),
        );
        params.set("maximum_number_of_tokens", String(tokens));
      } else {
        params.set("text_decorations", "false");
      }
      return {
        method: "GET",
        url: `${base(settings, DEFAULT_ENDPOINTS.brave)}${path}?${params.toString()}`,
        headers: { ...json, "X-Subscription-Token": token },
      };
    }
    case "tavily": {
      const token = requireKey(settings);
      const body: Record<string, unknown> = {
        query: query.query,
        search_depth: "basic",
        max_results: query.count,
        include_answer: false,
        include_raw_content: false,
        include_images: false,
      };
      if (query.recency) body.time_range = query.recency;
      return {
        method: "POST",
        url: `${base(settings, DEFAULT_ENDPOINTS.tavily)}/search`,
        headers: { ...json, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      };
    }
    case "exa": {
      const token = requireKey(settings);
      const body: Record<string, unknown> = {
        query: query.query,
        numResults: query.count,
        contents: { highlights: true },
      };
      if (query.recency) {
        body.startPublishedDate = new Date(now - RECENCY_DAYS[query.recency] * 86_400_000).toISOString();
      }
      return {
        method: "POST",
        url: `${base(settings, DEFAULT_ENDPOINTS.exa)}/search`,
        headers: { ...json, "Content-Type": "application/json", "x-api-key": token },
        body: JSON.stringify(body),
      };
    }
    case "searxng": {
      if (!settings.baseUrl) throw new WebToolError("no-searxng-url");
      const params = new URLSearchParams({ q: query.query, format: "json", pageno: "1" });
      if (query.recency) params.set("time_range", query.recency);
      return { method: "GET", url: `${base(settings, settings.baseUrl)}/search?${params.toString()}`, headers: json };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Response mapping
// ---------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Plain text from a provider snippet: tags removed, entities decoded, whitespace collapsed. */
export function cleanSnippet(value: unknown): string {
  if (typeof value !== "string") return "";
  // Strip tags until none is left, so nested fragments such as `<a<b>>` cannot leave a tag behind.
  let text = value;
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  }
  return text
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, name: string) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      return ENTITIES[name.toLowerCase()] ?? match;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function item(title: unknown, url: unknown, snippets: unknown[]): WebSearchResultItem | undefined {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return undefined;
  const snippet = snippets
    .map(cleanSnippet)
    .filter((s) => s !== "")
    .join(" … ");
  return { title: cleanSnippet(title) || url, url, snippet };
}

/** Maps a provider's JSON answer to result items (invalid entries are skipped). */
export function parseSearchResponse(
  provider: WebProviderId,
  braveMode: BraveMode,
  body: unknown,
  count: number,
): WebSearchResultItem[] {
  let raw: (WebSearchResultItem | undefined)[] = [];
  switch (provider) {
    case "brave":
      raw =
        braveMode === "llm-context"
          ? asArray(field(field(body, "grounding"), "generic")).map((r) =>
              item(field(r, "title"), field(r, "url"), asArray(field(r, "snippets"))),
            )
          : asArray(field(field(body, "web"), "results")).map((r) =>
              item(field(r, "title"), field(r, "url"), [field(r, "description")]),
            );
      break;
    case "tavily":
      raw = asArray(field(body, "results")).map((r) => item(field(r, "title"), field(r, "url"), [field(r, "content")]));
      break;
    case "exa":
      raw = asArray(field(body, "results")).map((r) => {
        const highlights = asArray(field(r, "highlights"));
        const fallback = typeof field(r, "text") === "string" ? [String(field(r, "text")).slice(0, 600)] : [];
        return item(field(r, "title"), field(r, "url"), highlights.length > 0 ? highlights : fallback);
      });
      break;
    case "searxng":
      raw = asArray(field(body, "results")).map((r) => item(field(r, "title"), field(r, "url"), [field(r, "content")]));
      break;
  }
  const seen = new Set<string>();
  const out: WebSearchResultItem[] = [];
  for (const entry of raw) {
    if (!entry || seen.has(entry.url)) continue;
    seen.add(entry.url);
    out.push(entry);
    if (out.length >= count) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// HTTP with retries
// ---------------------------------------------------------------------------------------------

/** `Retry-After` in milliseconds (seconds or an HTTP date), or undefined. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * `fetch` that follows redirects only within the request's origin (at most `WEB_LIMITS.maxRedirects`). The API
 * key travels in a header (Brave, Exa, Tavily) or the body, and `fetch` keeps custom headers and a 307/308 body
 * on a cross-origin redirect: such a redirect is returned unfollowed, and the caller reports the status.
 */
export async function fetchSameOrigin(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit & { method: string },
): Promise<Response> {
  const { method: firstMethod, body: firstBody, ...rest } = init;
  let current = new URL(url);
  let method = firstMethod;
  let body = firstBody;
  for (let hops = 0; ; hops++) {
    const response = await doFetch(current.href, {
      ...rest,
      method,
      ...(body !== undefined && body !== null ? { body } : {}),
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location || hops >= WEB_LIMITS.maxRedirects) return response;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return response;
    }
    if (next.origin !== current.origin) return response;
    await response.body?.cancel().catch(() => undefined);
    // Like a browser: 303, and 301/302 after a POST, continue as a GET without a body.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
    }
    current = next;
  }
}

/** Runs one search against the configured provider and maps the answer. Throws `WebToolError`. */
export async function runSearch(
  settings: ProviderSettings,
  query: SearchQuery,
  options: SearchHttpOptions = {},
): Promise<WebSearchResultItem[]> {
  const now = options.now ?? Date.now;
  const request = buildSearchRequest(settings, query, now());
  const doFetch = options.fetch ?? fetch;
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelay = options.baseDelayMs ?? 500;
  const maxDelay = options.maxDelayMs ?? 4000;
  const timeoutMs = options.timeoutMs ?? WEB_LIMITS.fetchTimeoutMs;

  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw abortError();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let response: Response;
    let text: string;
    try {
      response = await fetchSameOrigin(doFetch, request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body !== undefined ? { body: request.body } : {}),
        signal,
      });
      text = await response.text();
    } catch (error) {
      if (options.signal?.aborted) throw abortError();
      if (timeout.aborted || (isAbortError(error) && !options.signal?.aborted)) throw new WebToolError("timeout");
      throw new WebToolError("network");
    }

    if (response.ok) {
      try {
        return parseSearchResponse(settings.provider, settings.braveMode, JSON.parse(text), query.count);
      } catch {
        throw new WebToolError("provider-error", { provider: settings.provider, status: response.status });
      }
    }
    if (settings.provider === "searxng" && response.status === 403) throw new WebToolError("searxng-json-disabled");
    if (retryable(response.status) && attempt < maxRetries) {
      const hinted = response.status === 429 ? retryAfterMs(response.headers.get("retry-after"), now()) : undefined;
      const delay = Math.min(maxDelay, hinted ?? baseDelay * 2 ** attempt);
      await sleep(delay, options.signal);
      continue;
    }
    if (response.status === 429) throw new WebToolError("rate-limited");
    throw new WebToolError("provider-error", { provider: settings.provider, status: response.status });
  }
}
