import zlib from "node:zlib";
import { webErrorText } from "@shared/web";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARTICLE_MARKER, type FakePages, startFakePages } from "../../../test/mocks/fake-search";
import { WebToolError } from "./errors";
import { checkDestination, parseFetchUrl, type ResolvedAddress, type SafeFetchOptions, safeFetch } from "./net";

let pages: FakePages;
let port: number;

beforeAll(async () => {
  pages = await startFakePages();
  port = pages.port;
});
afterAll(async () => {
  await pages.close();
});

/** A resolver from a fixed table. Unknown names fail like NXDOMAIN. */
function table(entries: Record<string, string[]>, calls: string[] = []): (host: string) => Promise<ResolvedAddress[]> {
  return async (host) => {
    calls.push(host);
    const list = entries[host];
    if (!list) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
}

const PUBLIC = "203.0.113.5";
const DNS = {
  "public.test": [PUBLIC],
  "dual.test": [PUBLIC, "2001:db8::5"],
  "mixed.test": [PUBLIC, "10.0.0.7"],
  "mixed6.test": ["2001:db8::5", "fd00::1"],
  "mapped.test": ["::ffff:10.0.0.1"],
  "mapped-loop.test": ["::ffff:127.0.0.1"],
  "metadata.test": ["169.254.169.254"],
  "cgnat.test": ["100.64.1.1"],
  "internal.test": ["10.0.0.7"],
  "linklocal6.test": ["fe80::1"],
  "nat64.test": ["64:ff9b::a00:1"],
};

/** Fetch options that resolve test names from DNS above and connect public answers to the fake server. */
function viaFake(extra: Partial<SafeFetchOptions> = {}): SafeFetchOptions {
  return {
    localPolicy: "never",
    resolve: table(DNS),
    connectAddress: (checked) => (checked === PUBLIC || checked === "2001:db8::5" ? "127.0.0.1" : checked),
    ...extra,
  };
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

describe("checkDestination: every resolved address is checked", () => {
  const blocked: [string, string][] = [
    ["mixed public and private IPv4 answers", "http://mixed.test/"],
    ["mixed public and unique-local IPv6 answers", "http://mixed6.test/"],
    ["an IPv4-mapped IPv6 answer into 10/8", "http://mapped.test/"],
    ["an IPv4-mapped IPv6 answer into loopback", "http://mapped-loop.test/"],
    ["the cloud metadata address", "http://metadata.test/"],
    ["carrier-grade NAT", "http://cgnat.test/"],
    ["an RFC 1918 answer", "http://internal.test/"],
    ["IPv6 link-local", "http://linklocal6.test/"],
    ["NAT64 of a private address", "http://nat64.test/"],
    ["a loopback literal", "http://127.0.0.1/"],
    ["an IPv4-mapped IPv6 literal", "http://[::ffff:127.0.0.1]/"],
    ["the IPv6 loopback literal", "http://[::1]:8080/"],
    ["a decimal IPv4 literal (normalized by the URL parser)", "http://2130706433/"],
    ["a hex IPv4 literal", "http://0x7f.0.0.1/"],
    ["the unspecified address", "http://0.0.0.0/"],
    ["localhost", "http://localhost:3000/"],
    ["a .localhost name", "http://app.localhost/"],
  ];
  for (const [label, url] of blocked) {
    it(`blocks ${label}`, async () => {
      const error = await failure(checkDestination(parseFetchUrl(url), viaFake()));
      expect(error.code).toBe("blocked-private");
      expect(error.message).toBe(webErrorText("blocked-private"));
    });
  }

  it("allows names whose answers are all public, and returns every address", async () => {
    expect(await checkDestination(parseFetchUrl("https://dual.test/x"), viaFake())).toEqual([
      { address: PUBLIC, family: 4 },
      { address: "2001:db8::5", family: 6 },
    ]);
  });

  it("does not look up localhost at all when local access is off", async () => {
    const calls: string[] = [];
    await failure(checkDestination(parseFetchUrl("http://localhost/"), viaFake({ resolve: table(DNS, calls) })));
    expect(calls).toEqual([]);
  });

  it("allows private destinations with allowLocalFetch: always", async () => {
    await expect(
      checkDestination(parseFetchUrl("http://mixed.test/"), viaFake({ localPolicy: "always" })),
    ).resolves.toHaveLength(2);
    await expect(
      checkDestination(parseFetchUrl("http://127.0.0.1/"), viaFake({ localPolicy: "always" })),
    ).resolves.toHaveLength(1);
  });

  it("with allowLocalFetch: ask, allows only hosts whose name already looks local", async () => {
    // The approval gate saw these as private and asked the user.
    await expect(
      checkDestination(parseFetchUrl("http://127.0.0.1:8000/"), viaFake({ localPolicy: "ask" })),
    ).resolves.toHaveLength(1);
    // A public-looking name that resolves to a private address was never shown as local: refused.
    const error = await failure(
      checkDestination(parseFetchUrl("http://internal.test/"), viaFake({ localPolicy: "ask" })),
    );
    expect(error.code).toBe("blocked-private");
  });

  it("exempts the configured SearXNG origin only, and only on the first hop", async () => {
    const options = viaFake({ exemptOrigins: ["http://127.0.0.1:8888"] });
    await expect(checkDestination(parseFetchUrl("http://127.0.0.1:8888/search?q=x"), options)).resolves.toHaveLength(1);
    expect((await failure(checkDestination(parseFetchUrl("http://127.0.0.1:8889/"), options))).code).toBe(
      "blocked-private",
    );
    // A redirect hop is checked against `allowLocalFetch` like any other URL.
    expect(
      (await failure(checkDestination(parseFetchUrl("http://127.0.0.1:8888/search?q=x"), options, false))).code,
    ).toBe("blocked-private");
  });

  it("treats a failed lookup as a network error", async () => {
    expect((await failure(checkDestination(parseFetchUrl("http://nxdomain.test/"), viaFake()))).code).toBe("network");
  });
});

describe("parseFetchUrl", () => {
  it.each([
    ["file:///etc/passwd", "blocked-scheme"],
    ["ftp://example.com/", "blocked-scheme"],
    ["javascript:alert(1)", "blocked-scheme"],
    ["data:text/html,hi", "blocked-scheme"],
    ["not a url", "invalid-url"],
    ["", "invalid-url"],
  ])("%s -> %s", (url, code) => {
    expect(() => parseFetchUrl(url)).toThrowError(webErrorText(code as "invalid-url"));
  });
});

describe("safeFetch", () => {
  it("blocks the fake server on 127.0.0.1 by default", async () => {
    const error = await failure(safeFetch(`${pages.url}/article`, { localPolicy: "never" }));
    expect(error.code).toBe("blocked-private");
  });

  it("connects to the checked address (DNS answers cannot change in between)", async () => {
    const calls: string[] = [];
    // A rebinding resolver: the first answer is public, any later answer would be private.
    let first = true;
    const rebinding = async (host: string): Promise<ResolvedAddress[]> => {
      calls.push(host);
      const address = first ? PUBLIC : "10.0.0.7";
      first = false;
      return [{ address, family: 4 }];
    };
    const response = await safeFetch(`http://public.test:${port}/article`, viaFake({ resolve: rebinding }));
    expect(calls).toEqual(["public.test"]);
    expect(response.status).toBe(200);
    expect(response.body.toString("utf8")).toContain(ARTICLE_MARKER);
    // The request went out under the original name (Host header), not the address.
    expect(pages.requests.at(-1)?.headers.host).toBe(`public.test:${port}`);
  });

  it("follows relative redirects and validates every hop", async () => {
    const calls: string[] = [];
    const response = await safeFetch(
      `http://public.test:${port}/redirect-chain?n=3`,
      viaFake({ resolve: table(DNS, calls) }),
    );
    expect(response.redirects).toBe(3);
    expect(response.finalUrl).toBe(`http://public.test:${port}/article`);
    expect(calls).toEqual(["public.test", "public.test", "public.test", "public.test"]);
  });

  it("does not follow a redirect to another origin: it names the target without requesting it", async () => {
    for (const target of [
      `http://127.0.0.1:${port}/article`,
      `http://internal.test:${port}/`,
      "http://[::ffff:a9fe:a9fe]/",
      `https://public.test:${port}/article`,
      `http://public.test:${port + 1}/article`,
    ]) {
      const calls: string[] = [];
      const before = pages.requests.length;
      const url = `http://public.test:${port}/redirect-to?url=${encodeURIComponent(target)}`;
      // `always` would allow the private targets: they are still not requested.
      const response = await safeFetch(url, viaFake({ localPolicy: "always", resolve: table(DNS, calls) }));
      expect(response).toMatchObject({ redirectTo: new URL(target).href, redirects: 0, status: 302 });
      expect(response.body.length).toBe(0);
      expect(calls).toEqual(["public.test"]);
      expect(pages.requests.length - before).toBe(1);
    }
  });

  it("validates every same-origin hop again (a name that turns private on the second lookup is blocked)", async () => {
    let lookups = 0;
    const turning = async (): Promise<ResolvedAddress[]> => [
      { address: lookups++ === 0 ? PUBLIC : "10.0.0.7", family: 4 },
    ];
    const error = await failure(
      safeFetch(`http://public.test:${port}/redirect-chain?n=1`, viaFake({ resolve: turning })),
    );
    expect(error.code).toBe("blocked-private");
  });

  it("blocks a redirect to another scheme", async () => {
    const url = `http://public.test:${port}/redirect-to?url=${encodeURIComponent("file:///etc/passwd")}`;
    expect((await failure(safeFetch(url, viaFake()))).code).toBe("blocked-scheme");
  });

  it("allows 5 redirects and refuses the 6th", async () => {
    await expect(safeFetch(`http://public.test:${port}/redirect-chain?n=5`, viaFake())).resolves.toMatchObject({
      redirects: 5,
    });
    const error = await failure(safeFetch(`http://public.test:${port}/redirect-chain?n=6`, viaFake()));
    expect(error.message).toBe("too many redirects (more than 5)");
    expect((await failure(safeFetch(`http://public.test:${port}/redirect-loop`, viaFake()))).code).toBe(
      "too-many-redirects",
    );
  });

  it("maps HTTP errors to the fixed texts", async () => {
    expect((await failure(safeFetch(`http://public.test:${port}/status/403`, viaFake()))).message).toBe(
      "HTTP 403 (site blocks bots). Try another result.",
    );
    expect((await failure(safeFetch(`http://public.test:${port}/status/404`, viaFake()))).message).toBe(
      "HTTP 404. Try another result.",
    );
  });

  it("times out", async () => {
    const error = await failure(safeFetch(`http://public.test:${port}/slow?ms=2000`, viaFake({ timeoutMs: 100 })));
    expect(error.message).toBe(webErrorText("timeout"));
  });

  it("refuses bodies over the limit, by Content-Length and while streaming", async () => {
    expect((await failure(safeFetch(`http://public.test:${port}/article`, viaFake({ maxBytes: 500 })))).code).toBe(
      "too-large",
    );
    expect((await failure(safeFetch(`http://public.test:${port}/big?kb=6000`, viaFake()))).message).toBe(
      "response larger than 5 MB",
    );
    // 64 KB of zeros compress to a few hundred bytes: only the decoded size can catch it.
    pages.setPage("/bomb", {
      headers: { "Content-Type": "text/plain", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(Buffer.alloc(64 * 1024)),
    });
    expect((await failure(safeFetch(`http://public.test:${port}/bomb`, viaFake({ maxBytes: 10_000 })))).code).toBe(
      "too-large",
    );
  });

  it("decodes gzip, deflate and brotli", async () => {
    const text = "compressed body";
    pages.setPage("/gz", { headers: { "Content-Encoding": "gzip" }, body: zlib.gzipSync(text) });
    pages.setPage("/df", { headers: { "Content-Encoding": "deflate" }, body: zlib.deflateSync(text) });
    pages.setPage("/br", { headers: { "Content-Encoding": "br" }, body: zlib.brotliCompressSync(text) });
    for (const path of ["/gz", "/df", "/br"]) {
      const response = await safeFetch(`http://public.test:${port}${path}`, viaFake());
      expect(response.body.toString("utf8")).toBe(text);
    }
  });

  it("passes an abort through as an AbortError", async () => {
    const controller = new AbortController();
    const pending = safeFetch(`http://public.test:${port}/slow?ms=2000`, viaFake({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
