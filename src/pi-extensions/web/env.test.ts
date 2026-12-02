import { WEB_CONFIG_ENV } from "@shared/web";
import { describe, expect, it } from "vitest";
import { OWNED_ENV_VARS, parseWebEnvironment, readWebEnvironment, resetWebEnvironmentForTests } from "./env";

describe("web environment", () => {
  it("reads keys, the SearXNG URL and the config, then scrubs every PIA_* variable", () => {
    const env: Record<string, string | undefined> = {
      PIA_BRAVE_API_KEY: "brave-secret",
      PIA_TAVILY_API_KEY: "tavily-secret",
      PIA_SEARXNG_URL: "http://127.0.0.1:8888/",
      [WEB_CONFIG_ENV]: JSON.stringify({ provider: "tavily", braveMode: "llm-context", allowLocalFetch: "ask" }),
      PATH: "/usr/bin",
    };
    const parsed = parseWebEnvironment(env);
    expect(parsed).toEqual({
      enabled: true,
      endpoints: {},
      config: { provider: "tavily", braveMode: "llm-context", allowLocalFetch: "ask" },
      keys: { brave: "brave-secret", tavily: "tavily-secret" },
      searxngUrl: "http://127.0.0.1:8888",
    });
    expect(Object.keys(env)).toEqual(["PATH"]);
  });

  it("falls back to the conventional names without deleting them", () => {
    const env: Record<string, string | undefined> = { BRAVE_API_KEY: "from-shell", EXA_API_KEY: " exa " };
    const parsed = parseWebEnvironment(env);
    expect(parsed.keys).toEqual({ brave: "from-shell", exa: "exa" });
    expect(env.BRAVE_API_KEY).toBe("from-shell");
  });

  it("prefers the host variable over the conventional one", () => {
    const parsed = parseWebEnvironment({ PIA_BRAVE_API_KEY: "host", BRAVE_API_KEY: "shell" });
    expect(parsed.keys.brave).toBe("host");
  });

  it("defaults bad or missing config and honors enabled:false and endpoint overrides", () => {
    expect(parseWebEnvironment({ [WEB_CONFIG_ENV]: "{not json" }).config).toEqual({
      provider: "brave",
      braveMode: "web",
      allowLocalFetch: "never",
    });
    const parsed = parseWebEnvironment({
      [WEB_CONFIG_ENV]: JSON.stringify({
        enabled: false,
        endpoints: { brave: "http://127.0.0.1:5/", exa: "ftp://x", nope: "http://x" },
      }),
    });
    expect(parsed.enabled).toBe(false);
    expect(parsed.endpoints).toEqual({ brave: "http://127.0.0.1:5" });
  });

  it("ignores a SearXNG URL that is not http(s)", () => {
    expect(parseWebEnvironment({ PIA_SEARXNG_URL: "file:///etc" }).searxngUrl).toBeUndefined();
  });

  it("keeps the values for a reload after the variables are gone", () => {
    const slot = {};
    const env: Record<string, string | undefined> = { PIA_EXA_API_KEY: "exa-secret" };
    const first = readWebEnvironment(env, slot);
    expect(env.PIA_EXA_API_KEY).toBeUndefined();
    const again = readWebEnvironment(env, slot);
    expect(again).toBe(first);
    expect(again.keys.exa).toBe("exa-secret");
    // The stored copy is not enumerable, so it does not show up when the object is inspected or serialized.
    expect(Object.keys(slot)).toEqual([]);
    expect(JSON.stringify(slot)).toBe("{}");
    resetWebEnvironmentForTests(slot);
    expect(readWebEnvironment({}, slot).keys).toEqual({});
  });

  it("owns exactly the PIA_* variables", () => {
    expect([...OWNED_ENV_VARS].sort()).toEqual([
      "PIA_BRAVE_API_KEY",
      "PIA_EXA_API_KEY",
      "PIA_SEARXNG_URL",
      "PIA_TAVILY_API_KEY",
      "PIA_WEB_CONFIG",
    ]);
  });
});
