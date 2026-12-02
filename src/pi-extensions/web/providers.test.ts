import { webErrorText } from "@shared/web";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FakeSearch, startFakeSearch } from "../../../test/mocks/fake-search";
import { WebToolError } from "./errors";
import {
  BRAVE_LLM_CONTEXT_TOKENS,
  buildSearchRequest,
  cleanSnippet,
  type ProviderSettings,
  parseSearchResponse,
  retryAfterMs,
  runSearch,
  type SearchQuery,
} from "./providers";

const KEY = "test-key-abc";
let search: FakeSearch;

beforeAll(async () => {
  search = await startFakeSearch({ apiKey: KEY, resultBaseUrl: "https://pages.example" });
});
afterAll(async () => {
  await search.close();
});
beforeEach(() => {
  search.requests.length = 0;
  search.setResults(undefined);
  search.rateLimit(0);
  search.failNext(0, 500);
});

const fast = { baseDelayMs: 1, maxDelayMs: 5 };
const query = (q: string, extra: Partial<SearchQuery> = {}): SearchQuery => ({
  query: q,
  count: 3,
  budgetTokens: 1000,
  ...extra,
});

function settings(provider: ProviderSettings["provider"], extra: Partial<ProviderSettings> = {}): ProviderSettings {
  const baseUrl = {
    brave: search.braveBaseUrl,
    tavily: search.tavilyBaseUrl,
    exa: search.exaBaseUrl,
    searxng: search.searxngBaseUrl,
  }[provider];
  return { provider, braveMode: "web", apiKey: KEY, baseUrl, ...extra };
}

async function failure(promise: Promise<unknown>): Promise<WebToolError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WebToolError) return error;
    throw error;
  }
  throw new Error("expected a WebToolError");
}

describe("Brave", () => {
  it("sends the subscription token, q, count and freshness, and maps web.results", async () => {
    const results = await runSearch(settings("brave"), query("pi atelier", { recency: "week" }), fast);
    const request = search.requests[0];
    expect(request?.path).toBe("/res/v1/web/search");
    expect(request?.headers["x-subscription-token"]).toBe(KEY);
    expect(request?.query).toMatchObject({ q: "pi atelier", count: "3", freshness: "pw", text_decorations: "false" });
    expect(results).toEqual([
      {
        title: "Result 1 for pi atelier",
        url: "https://pages.example/article?i=1",
        snippet: "Snippet 1 about pi atelier.",
      },
      {
        title: "Result 2 for pi atelier",
        url: "https://pages.example/article?i=2",
        snippet: "Snippet 2 about pi atelier.",
      },
      {
        title: "Result 3 for pi atelier",
        url: "https://pages.example/article?i=3",
        snippet: "Snippet 3 about pi atelier.",
      },
    ]);
  });

  it("uses the LLM Context endpoint with a clamped token cap", async () => {
    const results = await runSearch(
      settings("brave", { braveMode: "llm-context" }),
      query("grounding", { budgetTokens: 500 }),
      fast,
    );
    const request = search.requests[0];
    expect(request?.path).toBe("/res/v1/llm/context");
    expect(request?.query.maximum_number_of_tokens).toBe(String(BRAVE_LLM_CONTEXT_TOKENS.min));
    expect(results[0]).toEqual({
      title: "Result 1 for grounding",
      url: "https://pages.example/article?i=1",
      snippet: "Snippet 1 about grounding. … More detail 1 on grounding.",
    });
  });

  it("retries a 429 and succeeds", async () => {
    search.rateLimit(1);
    const results = await runSearch(settings("brave"), query("retry"), fast);
    expect(results).toHaveLength(3);
    expect(search.requests).toHaveLength(2);
  });

  it("gives up after the retries with the fixed rate-limit text", async () => {
    search.rateLimit(5);
    const error = await failure(runSearch(settings("brave"), query("busy"), { ...fast, maxRetries: 2 }));
    expect(error.code).toBe("rate-limited");
    expect(error.message).toBe(webErrorText("rate-limited"));
    expect(search.requests).toHaveLength(3);
  });

  it("retries 5xx but not 4xx", async () => {
    search.failNext(1, 503);
    expect(await runSearch(settings("brave"), query("flaky"), fast)).toHaveLength(3);
    expect(search.requests).toHaveLength(2);

    search.requests.length = 0;
    const error = await failure(runSearch(settings("brave", { apiKey: "wrong" }), query("x"), fast));
    expect(error.code).toBe("provider-error");
    expect(error.message).toBe("Brave search failed (HTTP 401).");
    expect(search.requests).toHaveLength(1);
  });

  it("refuses to run without a key", async () => {
    const error = await failure(runSearch(settings("brave", { apiKey: undefined }), query("x"), fast));
    expect(error.message).toBe("no API key for Brave. Ask the user to set it in settings.");
    expect(search.requests).toHaveLength(0);
  });
});

describe("Tavily", () => {
  it("posts with a bearer token, basic depth and time_range", async () => {
    const results = await runSearch(settings("tavily"), query("tavily q", { recency: "month" }), fast);
    const request = search.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/tavily/search");
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(request?.body ?? "{}")).toMatchObject({
      query: "tavily q",
      search_depth: "basic",
      max_results: 3,
      time_range: "month",
    });
    expect(results[0]).toEqual({
      title: "Result 1 for tavily q",
      url: "https://pages.example/article?i=1",
      snippet: "Snippet 1 about tavily q.",
    });
  });
});

describe("Exa", () => {
  it("posts with x-api-key, numResults and highlights", async () => {
    const now = Date.parse("2026-12-02T00:00:00Z");
    const results = await runSearch(settings("exa"), query("exa q", { recency: "day" }), { ...fast, now: () => now });
    const request = search.requests[0];
    expect(request?.path).toBe("/exa/search");
    expect(request?.headers["x-api-key"]).toBe(KEY);
    expect(JSON.parse(request?.body ?? "{}")).toEqual({
      query: "exa q",
      numResults: 3,
      contents: { highlights: true },
      startPublishedDate: "2026-12-01T00:00:00.000Z",
    });
    expect(results[1]?.snippet).toBe("Snippet 2 about exa q.");
  });
});

describe("SearXNG", () => {
  it("asks for JSON with time_range and keeps the first `count` results", async () => {
    const results = await runSearch(settings("searxng", { apiKey: undefined }), query("sx", { recency: "year" }), fast);
    expect(search.requests[0]?.query).toMatchObject({ q: "sx", format: "json", pageno: "1", time_range: "year" });
    expect(results).toHaveLength(3);
  });

  it("explains the 403 of an instance without the JSON format", async () => {
    const disabled = await startFakeSearch({ searxngJsonEnabled: false });
    try {
      const error = await failure(
        runSearch({ provider: "searxng", braveMode: "web", baseUrl: disabled.searxngBaseUrl }, query("x"), fast),
      );
      expect(error.code).toBe("searxng-json-disabled");
      expect(error.message).toContain('add "json" to search.formats');
    } finally {
      await disabled.close();
    }
  });

  it("needs a URL", async () => {
    const error = await failure(runSearch({ provider: "searxng", braveMode: "web" }, query("x"), fast));
    expect(error.code).toBe("no-searxng-url");
  });
});

describe("transport failures", () => {
  it("reports a refused connection as a network error", async () => {
    const error = await failure(runSearch(settings("brave", { baseUrl: "http://127.0.0.1:9" }), query("x"), fast));
    expect(error.code).toBe("network");
  });

  it("reports a stalled provider as a timeout", async () => {
    const stalled: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const error = await failure(runSearch(settings("brave"), query("x"), { ...fast, fetch: stalled, timeoutMs: 20 }));
    expect(error.code).toBe("timeout");
  });

  it("passes a caller abort through as an AbortError", async () => {
    const controller = new AbortController();
    const stalled: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const pending = runSearch(settings("brave"), query("x"), { ...fast, fetch: stalled, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("pure helpers", () => {
  it("builds requests without sending anything", () => {
    const request = buildSearchRequest(
      { provider: "brave", braveMode: "web", apiKey: "k" },
      { query: "a b", count: 5, budgetTokens: 900 },
    );
    expect(request.url).toBe("https://api.search.brave.com/res/v1/web/search?q=a+b&count=5&text_decorations=false");
  });

  it("cleans HTML out of snippets", () => {
    expect(cleanSnippet("<strong>Pi</strong> &amp; friends&#39; &#x41;PI\n  docs")).toBe("Pi & friends' API docs");
  });

  it("skips entries without an http(s) URL and duplicates", () => {
    const body = {
      web: {
        results: [
          { title: "a", url: "javascript:alert(1)", description: "x" },
          { title: "b", url: "https://b.example", description: "y" },
          { title: "b again", url: "https://b.example", description: "z" },
          { url: "https://c.example" },
        ],
      },
    };
    expect(parseSearchResponse("brave", "web", body, 10)).toEqual([
      { title: "b", url: "https://b.example", snippet: "y" },
      { title: "https://c.example", url: "https://c.example", snippet: "" },
    ]);
  });

  it("reads Retry-After in seconds or as a date", () => {
    expect(retryAfterMs("2")).toBe(2000);
    expect(retryAfterMs("Wed, 02 Dec 2026 00:00:05 GMT", Date.parse("2026-12-02T00:00:00Z"))).toBe(5000);
    expect(retryAfterMs(null)).toBeUndefined();
  });
});
