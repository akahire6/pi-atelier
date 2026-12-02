import { DEFAULT_WEB_SETTINGS, decodeWebRuntimeConfig, type WebSettings } from "@shared/web";
import { describe, expect, it } from "vitest";
import {
  buildWebLaunchEnv,
  encodeWebLaunchConfig,
  isValidSecretName,
  SECRET_KEY_PREFIX,
  type SecretBackend,
  SecretStore,
  webKeyName,
  webKeyStatus,
} from "./secrets";

/** In-memory SecretStorage; `withEvents` mimics VS Code, which reports this window's own changes too. */
function memoryBackend(withEvents = true): SecretBackend & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const listeners = new Set<(event: { key: string }) => unknown>();
  const fire = (key: string) => {
    for (const listener of listeners) listener({ key });
  };
  return {
    data,
    get: async (key) => data.get(key),
    store: async (key, value) => {
      data.set(key, value);
      if (withEvents) fire(key);
    },
    delete: async (key) => {
      data.delete(key);
      if (withEvents) fire(key);
    },
    ...(withEvents
      ? {
          onDidChange: (listener: (event: { key: string }) => unknown) => {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
          },
        }
      : {}),
  };
}

const settings = (patch: Partial<WebSettings> = {}): WebSettings => ({ ...DEFAULT_WEB_SETTINGS, ...patch });

describe("SecretStore", () => {
  it("stores trimmed values under a namespaced key and deletes on empty", async () => {
    const backend = memoryBackend();
    const secrets = new SecretStore(backend);
    await secrets.set("mcp.github.TOKEN", "  ghp_x  ");
    expect(backend.data.get(`${SECRET_KEY_PREFIX}mcp.github.TOKEN`)).toBe("ghp_x");
    expect(await secrets.get("mcp.github.TOKEN")).toBe("ghp_x");
    expect(await secrets.has("mcp.github.TOKEN")).toBe(true);
    await secrets.set("mcp.github.TOKEN", "   ");
    expect(await secrets.has("mcp.github.TOKEN")).toBe(false);
    expect(backend.data.size).toBe(0);
  });

  it("rejects names outside the allowed alphabet", async () => {
    expect(isValidSecretName("web.brave")).toBe(true);
    expect(isValidSecretName("models.http://127.0.0.1:8080")).toBe(true);
    expect(isValidSecretName("a b")).toBe(false);
    expect(isValidSecretName("x".repeat(257))).toBe(false);
    expect(isValidSecretName("")).toBe(false);
    await expect(new SecretStore(memoryBackend()).get("a b")).rejects.toThrow(/invalid secret name/);
  });

  it("reports changes to our names only, with or without backend events", async () => {
    for (const withEvents of [true, false]) {
      const backend = memoryBackend(withEvents);
      const secrets = new SecretStore(backend);
      const seen: string[] = [];
      const subscription = secrets.onDidChange((name) => seen.push(name));
      await secrets.setWebKey("brave", "k1");
      await secrets.clearWebKey("brave");
      await backend.store("someone.else", "x");
      subscription.dispose();
      await secrets.setWebKey("exa", "k2");
      expect(seen).toEqual(["web.brave", "web.brave"]);
    }
  });

  it("names web keys per provider", () => {
    expect(webKeyName("tavily")).toBe("web.tavily");
  });
});

describe("webKeyStatus", () => {
  it("prefers SecretStorage, then the environment, and never returns the value", async () => {
    const secrets = new SecretStore(memoryBackend());
    expect(await webKeyStatus(secrets, "brave", {}, {})).toEqual({ set: false, source: null });
    expect(await webKeyStatus(secrets, "brave", {}, { BRAVE_API_KEY: "shell" })).toEqual({
      set: true,
      source: "environment",
    });
    await secrets.setWebKey("brave", "stored");
    const status = await webKeyStatus(secrets, "brave", {}, { BRAVE_API_KEY: "shell" });
    expect(status).toEqual({ set: true, source: "secret-storage" });
    expect(JSON.stringify(status)).not.toContain("stored");
  });

  it("counts a SearXNG URL from settings or the environment", async () => {
    const secrets = new SecretStore(memoryBackend());
    expect(await webKeyStatus(secrets, "searxng", {}, {})).toEqual({ set: false, source: null });
    expect(await webKeyStatus(secrets, "searxng", { searxngUrl: "http://127.0.0.1:8888" }, {})).toEqual({
      set: true,
      source: null,
    });
    expect(await webKeyStatus(secrets, "searxng", {}, { SEARXNG_URL: "http://x" })).toEqual({
      set: true,
      source: "environment",
    });
  });
});

describe("buildWebLaunchEnv", () => {
  it("passes the active provider's key and the settings JSON", async () => {
    const secrets = new SecretStore(memoryBackend());
    await secrets.setWebKey("brave", "brave-key");
    await secrets.setWebKey("tavily", "tavily-key");
    const env = await buildWebLaunchEnv(secrets, settings({ braveMode: "llm-context", allowLocalFetch: "ask" }));
    expect(env).toEqual({
      PIA_WEB_CONFIG: JSON.stringify({
        provider: "brave",
        braveMode: "llm-context",
        allowLocalFetch: "ask",
        enabled: true,
      }),
      PIA_BRAVE_API_KEY: "brave-key",
    });
    expect(decodeWebRuntimeConfig(env.PIA_WEB_CONFIG)).toEqual({
      provider: "brave",
      braveMode: "llm-context",
      allowLocalFetch: "ask",
    });
  });

  it("passes the SearXNG URL and no key for SearXNG", async () => {
    const secrets = new SecretStore(memoryBackend());
    await secrets.setWebKey("brave", "brave-key");
    const env = await buildWebLaunchEnv(
      secrets,
      settings({ provider: "searxng", searxngUrl: " http://127.0.0.1:8888 " }),
    );
    expect(env.PIA_SEARXNG_URL).toBe("http://127.0.0.1:8888");
    expect(env.PIA_BRAVE_API_KEY).toBeUndefined();
  });

  it("passes only the settings when the tools are disabled", async () => {
    const secrets = new SecretStore(memoryBackend());
    await secrets.setWebKey("brave", "brave-key");
    const env = await buildWebLaunchEnv(secrets, settings({ enabled: false }));
    expect(Object.keys(env)).toEqual(["PIA_WEB_CONFIG"]);
    expect(JSON.parse(env.PIA_WEB_CONFIG ?? "{}").enabled).toBe(false);
  });

  it("omits a missing key (the extension then reports it to the model)", async () => {
    const env = await buildWebLaunchEnv(new SecretStore(memoryBackend()), settings({ provider: "exa" }));
    expect(Object.keys(env)).toEqual(["PIA_WEB_CONFIG"]);
    expect(encodeWebLaunchConfig(settings({ provider: "exa" }))).toBe(env.PIA_WEB_CONFIG);
  });
});
