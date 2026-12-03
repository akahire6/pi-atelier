import http from "node:http";
import type { AddressInfo } from "node:net";
import { classifyServer } from "@shared/models";
import { afterEach, describe, expect, it } from "vitest";
import { type MockOpenAIServerOptions, startMockOpenAIServer } from "../../../../test/mocks/openai-server";
import { httpJson, probeEndpoints, probeServer } from "./probe";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function mock(options: MockOpenAIServerOptions) {
  const server = await startMockOpenAIServer(options);
  closers.push(() => server.close());
  return server;
}

/** An origin where nothing listens (a port that was free a moment ago). */
async function deadOrigin(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe("probeServer + classifyServer against the mock personalities", () => {
  it("llama.cpp single-model server on a non-default port: runtime context, not the trained maximum", async () => {
    const server = await mock({
      personality: "llamacpp",
      modelId: "qwen3-coder-30b",
      nCtx: 65_536,
      nCtxTrain: 1_048_576,
      caps: { reasoning: true, reasoningEffortLevels: ["none", "low", "medium", "high"], vision: true },
    });
    const classification = classifyServer(await probeServer(server.url));
    expect(classification).toMatchObject({ status: "ok", kind: "llamacpp", router: false });
    if (classification.status !== "ok") throw new Error("unreachable");
    expect(classification.models).toEqual([
      expect.objectContaining({
        id: "qwen3-coder-30b",
        contextWindow: 65_536,
        contextWindowSource: "runtime",
        trainingContextWindow: 1_048_576,
        vision: true,
        tools: true,
        reasoning: { mode: "effort", levels: ["none", "low", "medium", "high"] },
      }),
    ]);
  });

  it.each([
    ["llamacpp-router", "llamacpp"],
    ["ollama", "ollama"],
    ["lmstudio", "lmstudio"],
    ["vllm", "vllm"],
    ["generic", "generic"],
  ] as const)("%s → %s", async (personality, kind) => {
    const server = await mock({ personality, nCtx: 16_384 });
    const classification = classifyServer(await probeServer(server.url));
    expect(classification).toMatchObject({ status: "ok", kind });
    if (classification.status !== "ok") throw new Error("unreachable");
    expect(classification.models[0]?.id).toBe("mock-model");
    if (kind !== "generic") expect(classification.models[0]?.contextWindow).toBe(16_384);
  });

  it("router mode: reads /props?model=<id> of each loaded model, as Pi's llama.cpp provider does", async () => {
    const server = await mock({
      personality: "llamacpp-router",
      modelId: "qwen.gguf",
      nCtx: 32_768,
      caps: { chatTemplate: "{% if enable_thinking %}<think>{% endif %}", vision: true, reasoning: false },
    });
    const probe = await probeServer(server.url);
    expect(Object.keys(probe.llamaModelProps ?? {})).toEqual(["qwen.gguf"]);
    const classification = classifyServer(probe);
    if (classification.status !== "ok") throw new Error("unreachable");
    expect(classification.router).toBe(true);
    expect(classification.models[0]).toMatchObject({ reasoning: { mode: "chat-template" }, vision: true });
  });

  it("does not detect an unrelated JSON API (as on port 8000)", async () => {
    const server = await mock({ personality: "not-llm" });
    expect(classifyServer(await probeServer(server.url))).toEqual({ status: "not-model-server", httpStatus: 404 });
    // Stage 2 is not even attempted.
    expect(server.auxRequests.map((r) => r.path)).toEqual(["/v1/models"]);
  });

  it("reports nothing there when the connection is refused", async () => {
    const probe = await probeServer(await deadOrigin());
    expect(probe.v1Models).toEqual({ status: null, failure: "refused" });
    expect(classifyServer(probe)).toEqual({ status: "absent" });
  });
});

describe("keys", () => {
  it("reports 401 as needs-key and succeeds with the key", async () => {
    const server = await mock({ personality: "llamacpp", apiKey: "s3cret" });
    expect(classifyServer(await probeServer(server.url))).toEqual({ status: "needs-key" });
    const withKey = classifyServer(await probeServer(server.url, { apiKey: "s3cret" }));
    expect(withKey).toMatchObject({ status: "ok", kind: "llamacpp" });
    expect(server.auxRequests.at(-1)?.headers.authorization).toBe("Bearer s3cret");
  });
});

describe("limits", () => {
  it("times out a slow endpoint", async () => {
    const server = await mock({ personality: "generic" });
    server.route("GET", "/v1/models", async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return { json: { data: [] } };
    });
    const started = Date.now();
    const probe = await probeServer(server.url, { requestTimeoutMs: 100 });
    expect(probe.v1Models).toEqual({ status: null, failure: "timeout" });
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("refuses bodies above the size limit", async () => {
    const server = await mock({ personality: "generic" });
    server.route("GET", "/v1/models", () => ({ json: { data: [{ id: "x".repeat(5000) }] } }));
    const probe = await probeServer(server.url, { maxBodyBytes: 1000 });
    expect(probe.v1Models).toEqual({ status: 200, failure: "error" });
    expect(classifyServer(probe).status).toBe("not-model-server");
  });

  it("does not follow redirects", async () => {
    const server = await mock({ personality: "generic" });
    server.route("GET", "/v1/models", () => ({
      status: 302,
      headers: { location: "http://example.invalid/" },
      text: "",
    }));
    const result = await httpJson(`${server.url}/v1/models`);
    expect(result.status).toBe(302);
  });
});

describe("probeEndpoints", () => {
  it("probes several endpoints in parallel, keeps their order and attaches keys per origin", async () => {
    const llama = await mock({ personality: "llamacpp", apiKey: "k1" });
    const other = await mock({ personality: "not-llm" });
    const dead = await deadOrigin();
    const outcomes = await probeEndpoints(
      [
        { origin: dead, source: "default-port" },
        { origin: llama.url, source: "user" },
        { origin: other.url, source: "default-port" },
      ],
      { apiKeyFor: (origin) => (origin === llama.url ? "k1" : undefined) },
    );
    expect(outcomes.map((o) => o.classification.status)).toEqual(["absent", "ok", "not-model-server"]);
    expect(other.auxRequests.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("stops a stage at its deadline", async () => {
    const slow = await mock({ personality: "generic" });
    slow.route("GET", "/v1/models", async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { json: { data: [] } };
    });
    const started = Date.now();
    const [outcome] = await probeEndpoints([{ origin: slow.url, source: "user" }], {
      stageTimeoutMs: 150,
      requestTimeoutMs: 5_000,
    });
    expect(outcome?.classification).toEqual({ status: "absent" });
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
