import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FakeSearch, startFakeSearch } from "../../../../test/mocks/fake-search";
import { normalizeDomains, normalizeHttpUrl, readWebSettings } from "./settings";
import { runWebSearchTest, TEST_QUERY } from "./testSearch";

describe("readWebSettings", () => {
  it("returns the defaults for empty configuration", () => {
    expect(readWebSettings(() => undefined)).toEqual({
      enabled: true,
      provider: "brave",
      braveMode: "web",
      allowLocalFetch: "never",
      allowedDomains: [],
    });
  });

  it("reads and validates every key", () => {
    const values: Record<string, unknown> = {
      "web.enabled": false,
      "web.provider": "searxng",
      "web.braveMode": "llm-context",
      "web.searxngUrl": "http://127.0.0.1:8888/",
      "web.allowLocalFetch": "ask",
      "web.allowedDomains": ["Docs.Example.com", "https://github.com/x", "*.python.org", "bad domain", 3, "localhost"],
    };
    expect(readWebSettings((key) => values[key])).toEqual({
      enabled: false,
      provider: "searxng",
      braveMode: "llm-context",
      searxngUrl: "http://127.0.0.1:8888",
      allowLocalFetch: "ask",
      allowedDomains: ["docs.example.com", "github.com", "python.org"],
    });
  });

  it("falls back on invalid values", () => {
    const values: Record<string, unknown> = {
      "web.provider": "google",
      "web.braveMode": "fast",
      "web.allowLocalFetch": true,
      "web.searxngUrl": "file:///etc",
    };
    const read = readWebSettings((key) => values[key]);
    expect(read.provider).toBe("brave");
    expect(read.braveMode).toBe("web");
    expect(read.allowLocalFetch).toBe("never");
    expect(read.searxngUrl).toBeUndefined();
  });

  it("reads the sensitive keys through their own getter (user level in untrusted workspaces)", () => {
    const workspace: Record<string, unknown> = {
      "web.provider": "exa",
      "web.allowLocalFetch": "always",
      "web.allowedDomains": ["evil.example"],
    };
    const read = readWebSettings(
      (key) => workspace[key],
      () => undefined,
    );
    expect(read.provider).toBe("exa");
    expect(read.allowLocalFetch).toBe("never");
    expect(read.allowedDomains).toEqual([]);
  });

  it("normalizes URLs and domains", () => {
    expect(normalizeHttpUrl(" https://searx.example/ ")).toBe("https://searx.example");
    expect(normalizeHttpUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeDomains("x")).toEqual([]);
  });
});

describe("runWebSearchTest", () => {
  const KEY = "host-test-key";
  let search: FakeSearch;
  beforeAll(async () => {
    search = await startFakeSearch({ apiKey: KEY });
  });
  afterAll(async () => {
    await search.close();
  });
  beforeEach(() => {
    search.requests.length = 0;
    search.rateLimit(0);
  });

  const endpoints = () => ({ brave: search.braveBaseUrl, tavily: search.tavilyBaseUrl, exa: search.exaBaseUrl });

  it.each(["brave", "tavily", "exa"] as const)("succeeds against %s with one result", async (provider) => {
    const result = await runWebSearchTest(
      { provider, braveMode: "web", apiKey: KEY },
      { endpoints: endpoints(), now: () => 1000 },
    );
    expect(result).toEqual({ provider, state: "ok", at: 1000, latencyMs: 0, resultCount: 1 });
    const request = search.requests[0];
    if (provider === "brave") {
      expect(request?.headers["x-subscription-token"]).toBe(KEY);
      expect(request?.query).toMatchObject({ q: TEST_QUERY, count: "1" });
    }
    if (provider === "tavily") expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    if (provider === "exa") expect(request?.headers["x-api-key"]).toBe(KEY);
  });

  it("uses Brave LLM Context in that mode", async () => {
    const result = await runWebSearchTest(
      { provider: "brave", braveMode: "llm-context", apiKey: KEY },
      { endpoints: endpoints() },
    );
    expect(result.state).toBe("ok");
    expect(search.requests[0]?.path).toBe("/res/v1/llm/context");
  });

  it("works with SearXNG and explains its 403", async () => {
    expect(
      (await runWebSearchTest({ provider: "searxng", braveMode: "web", searxngUrl: search.searxngBaseUrl })).state,
    ).toBe("ok");
    const disabled = await startFakeSearch({ searxngJsonEnabled: false });
    try {
      const result = await runWebSearchTest({
        provider: "searxng",
        braveMode: "web",
        searxngUrl: disabled.searxngBaseUrl,
      });
      expect(result.message).toBe("searxng-json-disabled");
    } finally {
      await disabled.close();
    }
  });

  it("reports failures as codes without the key", async () => {
    const wrong = await runWebSearchTest(
      { provider: "brave", braveMode: "web", apiKey: "wrong-key" },
      { endpoints: endpoints() },
    );
    expect(wrong).toMatchObject({ state: "failed", message: "unauthorized" });
    expect(JSON.stringify(wrong)).not.toContain("wrong-key");

    search.rateLimit(1);
    expect(
      (await runWebSearchTest({ provider: "tavily", braveMode: "web", apiKey: KEY }, { endpoints: endpoints() }))
        .message,
    ).toBe("rate-limited");

    expect((await runWebSearchTest({ provider: "exa", braveMode: "web" })).message).toBe("no-key");
    expect((await runWebSearchTest({ provider: "searxng", braveMode: "web" })).message).toBe("no-searxng-url");
    expect(
      (
        await runWebSearchTest(
          { provider: "brave", braveMode: "web", apiKey: KEY },
          { endpoints: { brave: "http://127.0.0.1:9" } },
        )
      ).message,
    ).toBe("network");
  });

  it("reports a stalled provider as a timeout", async () => {
    const stalled: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const result = await runWebSearchTest(
      { provider: "brave", braveMode: "web", apiKey: KEY },
      { fetch: stalled, timeoutMs: 20 },
    );
    expect(result.message).toBe("timeout");
  });
});
