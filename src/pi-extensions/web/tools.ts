// `web_search` and `web_fetch` without Pi: parameter parsing, caches, the per-run search limit, fetching,
// extraction, paging and the result text. `index.ts` only registers these with Pi.

import {
  findPage,
  normalizeSearchCount,
  paginateText,
  WEB_LIMITS,
  WEB_RECENCY,
  type WebFetchDetails,
  type WebFetchParams,
  type WebRecency,
  type WebSearchDetails,
  type WebSearchParams,
  type WebSearchResultItem,
} from "@shared/web";
import { LruCache } from "./cache";
import { decodeBody } from "./charset";
import type { WebEnvironment } from "./env";
import { WebToolError } from "./errors";
import type { Extractor } from "./extractor";
import {
  type ContextUsageLike,
  formatCrossOriginRedirect,
  formatFetchPage,
  formatSearchResults,
  pageBodyBudget,
  webBudgets,
} from "./format";
import { parseFetchUrl, type SafeFetchOptions, safeFetch } from "./net";
import { type ProviderSettings, runSearch, type SearchHttpOptions } from "./providers";

/** The parts of Pi's tool context these tools use. */
export interface ToolContextLike {
  getContextUsage(): ContextUsageLike | undefined;
  model?: { contextWindow?: number } | undefined;
}

export interface ToolResult<D> {
  content: { type: "text"; text: string }[];
  details: D;
}

export interface WebToolsDeps {
  env: WebEnvironment;
  loadExtractor: () => Promise<Extractor>;
  /** Overrides for the provider HTTP client (tests: fast retries). */
  searchHttp?: Omit<SearchHttpOptions, "signal">;
  /** Overrides for page fetching (tests: resolver, connection mapping). */
  fetchOptions?: Pick<SafeFetchOptions, "resolve" | "connectAddress" | "timeoutMs" | "maxBytes" | "userAgent">;
  now?: () => number;
}

interface PageEntry {
  finalUrl: string;
  title?: string;
  text: string;
  /** The server redirected to another origin, which was not fetched (never cached). */
  redirectTo?: string;
  /** Pages computed for `budget` tokens. Kept while the budget does not shrink, so paging stays stable. */
  layout?: { budget: number; pages: string[] };
}

const SEARCH_CACHE_ENTRIES = 50;

function text<D>(value: string, details: D): ToolResult<D> {
  return { content: [{ type: "text", text: value }], details };
}

export function parseSearchParams(raw: unknown): Required<Pick<WebSearchParams, "query" | "count">> & {
  recency?: WebRecency;
} {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const query = typeof obj.query === "string" ? obj.query.replace(/\s+/g, " ").trim() : "";
  const count = normalizeSearchCount(typeof obj.count === "number" ? obj.count : Number(obj.count ?? Number.NaN));
  const recency = (WEB_RECENCY as readonly unknown[]).includes(obj.recency) ? (obj.recency as WebRecency) : undefined;
  return { query, count, ...(recency ? { recency } : {}) };
}

export function parseFetchParams(raw: unknown): Required<Pick<WebFetchParams, "url" | "page">> & { find?: string } {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  const pageNumber = typeof obj.page === "number" ? obj.page : Number(obj.page ?? 1);
  const page = Number.isFinite(pageNumber) && pageNumber >= 1 ? Math.floor(pageNumber) : 1;
  const find = typeof obj.find === "string" && obj.find.trim() !== "" ? obj.find.trim() : undefined;
  return { url, page, ...(find ? { find } : {}) };
}

type ContentKind = "html" | "text" | "unsupported";

/** HTML, other text, or something `web_fetch` does not read (PDF, images, archives…). */
export function classifyContent(contentType: string, body: Uint8Array): { kind: ContentKind; mime: string } {
  const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") return { kind: "html", mime };
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/javascript" ||
    mime === "application/x-javascript"
  ) {
    return { kind: "text", mime };
  }
  if (mime === "") {
    const head = Buffer.from(body.subarray(0, 1024)).toString("latin1");
    if (/^\s*(<!doctype html|<html[\s>])/i.test(head)) return { kind: "html", mime };
    if (!head.includes("\u0000")) return { kind: "text", mime };
  }
  return { kind: "unsupported", mime: mime || "unknown" };
}

/** Cache key for a URL: the parsed href without the fragment. */
function pageKey(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = "";
  return copy.href;
}

export class WebTools {
  private readonly pages: LruCache<PageEntry>;
  private readonly searchResults: LruCache<WebSearchResultItem[]>;
  private searchesThisRun = 0;

  constructor(private readonly deps: WebToolsDeps) {
    const now = deps.now ?? Date.now;
    this.pages = new LruCache(WEB_LIMITS.pageCacheEntries, WEB_LIMITS.pageCacheTtlMs, now);
    this.searchResults = new LruCache(SEARCH_CACHE_ENTRIES, WEB_LIMITS.searchCacheTtlMs, now);
  }

  /** Call when an agent run has settled: the next run gets a fresh search allowance. */
  resetRun(): void {
    this.searchesThisRun = 0;
  }

  get searchesUsed(): number {
    return this.searchesThisRun;
  }

  private providerSettings(): ProviderSettings {
    const { config, keys, searxngUrl, endpoints } = this.deps.env;
    const provider = config.provider;
    if (provider === "searxng") {
      return { provider, braveMode: config.braveMode, ...(searxngUrl ? { baseUrl: searxngUrl } : {}) };
    }
    const apiKey = keys[provider];
    const baseUrl = endpoints[provider];
    return {
      provider,
      braveMode: config.braveMode,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    };
  }

  async search(
    raw: unknown,
    signal: AbortSignal | undefined,
    ctx: ToolContextLike,
  ): Promise<ToolResult<WebSearchDetails>> {
    const params = parseSearchParams(raw);
    if (params.query === "") throw new WebToolError("empty-query");
    this.searchesThisRun++;
    if (this.searchesThisRun > WEB_LIMITS.searchesPerRun) throw new WebToolError("search-limit");

    const settings = this.providerSettings();
    const budget = webBudgets(ctx.getContextUsage(), ctx.model?.contextWindow).search;
    const key = [
      settings.provider,
      settings.braveMode,
      params.count,
      params.recency ?? "",
      params.query.toLowerCase(),
    ].join("\u0000");
    let results = this.searchResults.get(key);
    const cached = results !== undefined;
    if (!results) {
      results = await runSearch(
        settings,
        {
          query: params.query,
          count: params.count,
          budgetTokens: budget,
          ...(params.recency ? { recency: params.recency } : {}),
        },
        { ...(this.deps.searchHttp ?? {}), ...(signal ? { signal } : {}) },
      );
      this.searchResults.set(key, results);
    }
    const { text: body, shown } = formatSearchResults(settings.provider, params.query, results, budget);
    return text(body, {
      kind: "web_search",
      provider: settings.provider,
      query: params.query,
      results: shown,
      ...(cached ? { cached: true } : {}),
      untrusted: true,
    });
  }

  private async load(url: URL, signal: AbortSignal | undefined): Promise<PageEntry> {
    const { env } = this.deps;
    const exemptOrigins: string[] = [];
    if (env.searxngUrl) {
      try {
        exemptOrigins.push(new URL(env.searxngUrl).origin);
      } catch {
        // Ignored: env.ts only stores valid URLs.
      }
    }
    const response = await safeFetch(url.href, {
      localPolicy: env.config.allowLocalFetch,
      exemptOrigins,
      ...(signal ? { signal } : {}),
      ...(this.deps.fetchOptions ?? {}),
    });
    if (response.redirectTo !== undefined) {
      return { finalUrl: response.finalUrl, text: "", redirectTo: response.redirectTo };
    }
    const { kind, mime } = classifyContent(response.contentType, response.body);
    if (kind === "unsupported") throw new WebToolError("unsupported-content", { contentType: mime });
    const decoded = decodeBody(response.body, response.contentType, kind === "html" || mime.endsWith("xml"));
    if (kind === "text") return { finalUrl: response.finalUrl, text: decoded.trim() };
    const extractor = await this.deps.loadExtractor();
    const page = await extractor.extractHtml(decoded, response.finalUrl, signal);
    return { finalUrl: response.finalUrl, ...(page.title ? { title: page.title } : {}), text: page.markdown };
  }

  async fetch(
    raw: unknown,
    signal: AbortSignal | undefined,
    ctx: ToolContextLike,
  ): Promise<ToolResult<WebFetchDetails>> {
    const params = parseFetchParams(raw);
    const url = parseFetchUrl(params.url);
    const key = pageKey(url);

    let entry = this.pages.get(key);
    const cached = entry !== undefined;
    if (!entry) {
      entry = await this.load(url, signal);
      if (entry.redirectTo !== undefined) {
        const from = new URL(entry.finalUrl);
        return text(formatCrossOriginRedirect(from.host, entry.redirectTo), {
          kind: "web_fetch",
          url: url.href,
          finalUrl: entry.redirectTo,
          page: 1,
          pages: 1,
          untrusted: true,
        });
      }
      this.pages.set(key, entry);
    }

    const final = new URL(entry.finalUrl);
    const redirected = pageKey(final) !== key;
    const frame = {
      host: final.host,
      ...(entry.title ? { title: entry.title } : {}),
      ...(redirected ? { redirectedTo: entry.finalUrl } : {}),
    };
    const budget = pageBodyBudget(webBudgets(ctx.getContextUsage(), ctx.model?.contextWindow).fetch, frame);
    // Reuse the earlier layout unless the budget shrank: a smaller page size can repeat text but never skip it.
    if (!entry.layout || entry.layout.budget > budget) {
      entry.layout = { budget, pages: paginateText(entry.text, budget) };
    }
    const pages = entry.layout.pages;

    let page = params.page;
    if (params.find !== undefined) {
      const found = findPage(pages, params.find);
      if (found === undefined) throw new WebToolError("find-not-found", { find: params.find, pages: pages.length });
      page = found;
    }
    if (page > pages.length) throw new WebToolError("page-out-of-range", { page, pages: pages.length });

    const body = formatFetchPage(
      { ...frame, page, pages: pages.length, ...(params.find !== undefined ? { found: params.find } : {}) },
      pages[page - 1] ?? "",
    );
    return text(body, {
      kind: "web_fetch",
      url: url.href,
      finalUrl: entry.finalUrl,
      ...(entry.title ? { title: entry.title } : {}),
      page,
      pages: pages.length,
      ...(cached ? { cached: true } : {}),
      untrusted: true,
    });
  }
}
