import type { ModelsJson } from "@shared/models";
import { describe, expect, it } from "vitest";
import {
  candidateEndpoints,
  DEFAULT_LOCAL_PORTS,
  isLocalNetworkHost,
  llamaBaseUrlOrigin,
  normalizeEndpoint,
  ollamaHostOrigin,
  sortEndpoints,
  toEndpointVM,
} from "./detect";

describe("endpoint parsing", () => {
  it("normalizes what users type", () => {
    expect(normalizeEndpoint("127.0.0.1:8002")).toBe("http://127.0.0.1:8002");
    expect(normalizeEndpoint(" http://gpu-box:8080/v1/ ")).toBe("http://gpu-box:8080");
    expect(normalizeEndpoint("https://llm.lan")).toBe("https://llm.lan");
    expect(normalizeEndpoint("ftp://x")).toBeUndefined();
    expect(normalizeEndpoint("")).toBeUndefined();
  });

  it("reads OLLAMA_HOST like Ollama", () => {
    expect(ollamaHostOrigin("0.0.0.0")).toBe("http://127.0.0.1:11434");
    expect(ollamaHostOrigin("0.0.0.0:11500")).toBe("http://127.0.0.1:11500");
    expect(ollamaHostOrigin(":11500")).toBe("http://127.0.0.1:11500");
    expect(ollamaHostOrigin("http://gpu:11434")).toBe("http://gpu:11434");
    expect(ollamaHostOrigin(undefined)).toBeUndefined();
    expect(llamaBaseUrlOrigin("http://127.0.0.1:8081/v1")).toBe("http://127.0.0.1:8081");
  });

  it("tells local hosts from cloud APIs", () => {
    for (const host of [
      "127.0.0.1",
      "localhost",
      "[::1]",
      "192.168.1.20",
      "10.0.0.5",
      "gpu-box",
      "llm.local",
      "ai.home.arpa",
    ]) {
      expect(isLocalNetworkHost(host), host).toBe(true);
    }
    for (const host of ["api.openai.com", "openrouter.ai", "8.8.8.8"])
      expect(isLocalNetworkHost(host), host).toBe(false);
  });
});

describe("candidateEndpoints", () => {
  const modelsJson: ModelsJson = {
    providers: {
      local: { baseUrl: "http://localhost:8080/v1", api: "openai-completions" },
      tunnel: { baseUrl: "http://127.0.0.1:8002/v1" },
      openrouter: { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions" },
      anthropicProxy: { baseUrl: "http://127.0.0.1:9000", api: "anthropic-messages" },
    },
  };

  it("collects user, models.json, environment and default endpoints without duplicates", () => {
    const targets = candidateEndpoints({
      userEndpoints: ["127.0.0.1:8002", "http://gpu-box:8080"],
      modelsJson,
      env: { OLLAMA_HOST: "0.0.0.0", LLAMA_BASE_URL: "http://127.0.0.1:9931" },
    });
    expect(targets).toEqual([
      { origin: "http://127.0.0.1:8002", source: "user" },
      { origin: "http://gpu-box:8080", source: "user" },
      { origin: "http://localhost:8080", source: "models-json" },
      { origin: "http://127.0.0.1:9931", source: "environment" },
      { origin: "http://127.0.0.1:11434", source: "environment" },
      { origin: "http://127.0.0.1:1234", source: "default-port" },
      { origin: "http://127.0.0.1:8000", source: "default-port" },
    ]);
    // Never a cloud provider, never a non-OpenAI API.
    expect(targets.some((t) => t.origin.includes("openrouter") || t.origin.endsWith(":9000"))).toBe(false);
  });

  it("limits automatic scans to loopback", () => {
    const targets = candidateEndpoints({ userEndpoints: ["http://gpu-box:8080"], loopbackOnly: true });
    expect(targets.map((t) => t.origin)).toEqual(DEFAULT_LOCAL_PORTS.map((p) => `http://127.0.0.1:${p}`));
  });
});

describe("toEndpointVM", () => {
  it("links existing providers that point at the same server", () => {
    const vm = toEndpointVM(
      {
        target: { origin: "http://127.0.0.1:8080", source: "default-port" },
        probe: { origin: "http://127.0.0.1:8080", v1Models: { status: 200 } },
        classification: { status: "ok", kind: "llamacpp", router: false, models: [], warnings: [] },
        probedAt: 1,
      },
      { hasKey: false, modelsJson: { providers: { local: { baseUrl: "http://localhost:8080/v1" } } } },
    );
    expect(vm).toMatchObject({ status: "ok", kind: "llamacpp", existingProviderIds: ["local"], hasKey: false });
    const sorted = sortEndpoints([{ ...vm, status: "absent" }, vm]);
    expect(sorted[0]?.status).toBe("ok");
  });
});
