import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  finish,
  httpError,
  type MockOpenAIServerOptions,
  noFinish,
  startMockOpenAIServer,
  text,
  thinking,
  toolCall,
  usage,
} from "../../../../test/mocks/openai-server";
import { deepCheck, effectiveCompat, lightCheck, resolveApiKey, runtimeContextWindow } from "./health";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function mock(options: MockOpenAIServerOptions = {}) {
  const server = await startMockOpenAIServer(options);
  closers.push(() => server.close());
  return server;
}

const LLAMA_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: "max_tokens" as const,
};

describe("lightCheck", () => {
  it("is ok when the declared context matches", async () => {
    const server = await mock({ nCtx: 32_768 });
    const health = await lightCheck({
      baseUrl: server.baseUrl,
      modelId: "mock-model",
      configuredContextWindow: 32_768,
    });
    expect(health).toMatchObject({ state: "ok" });
  });

  it("reports context drift from the runtime value", async () => {
    const server = await mock({ nCtx: 65_536, nCtxTrain: 1_048_576 });
    const health = await lightCheck({ baseUrl: server.baseUrl, modelId: "whatever", configuredContextWindow: 131_072 });
    expect(health).toMatchObject({ state: "ctx-drift", configured: 131_072, actual: 65_536 });
  });

  it("reports a refused key", async () => {
    const server = await mock({ apiKey: "right" });
    expect(await lightCheck({ baseUrl: server.baseUrl, modelId: "m", apiKey: "wrong" })).toMatchObject({
      state: "auth-failed",
    });
    expect(await lightCheck({ baseUrl: server.baseUrl, modelId: "m", apiKey: "right" })).toMatchObject({ state: "ok" });
  });

  it("reports a model that is still loading (llama.cpp /health 503)", async () => {
    const server = await mock();
    server.route("GET", "/health", () => ({ status: 503, json: { error: { code: 503, message: "Loading model" } } }));
    expect(await lightCheck({ baseUrl: server.baseUrl, modelId: "m" })).toMatchObject({ state: "loading" });
  });

  it("reports an unreachable server within the time budget", async () => {
    const dead = http.createServer();
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", () => resolve()));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    expect(await lightCheck({ baseUrl: `http://127.0.0.1:${port}/v1`, modelId: "m" })).toMatchObject({
      state: "unreachable",
    });

    const slow = await mock();
    for (const path of ["/v1/models", "/health", "/props"]) {
      slow.route("GET", path, async () => {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        return { json: {} };
      });
    }
    const started = Date.now();
    expect(await lightCheck({ baseUrl: slow.baseUrl, modelId: "m" }, { timeoutMs: 200 })).toMatchObject({
      state: "unreachable",
    });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("never takes the trained maximum as the runtime value", () => {
    expect(
      runtimeContextWindow({ data: [{ id: "m", meta: { n_ctx_train: 1_048_576 } }] }, undefined, "m"),
    ).toBeUndefined();
    expect(
      runtimeContextWindow(
        { data: [{ id: "a", status: { value: "loaded", args: ["-c", "8192"] } }, { id: "b" }] },
        undefined,
        "a",
      ),
    ).toBe(8192);
  });
});

describe("deepCheck", () => {
  it("measures a healthy reasoning model with tool calls", async () => {
    const server = await mock();
    server.enqueue(
      [thinking("The user wants one word."), text("ready"), usage({ prompt_tokens: 20, completion_tokens: 9 })],
      [toolCall("get_weather", { city: "Tokyo" })],
    );
    const result = await deepCheck({
      baseUrl: server.baseUrl,
      modelId: "mock-model",
      reasoning: true,
      thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high", minimal: null, xhigh: null },
      compat: { ...LLAMA_COMPAT, supportsReasoningEffort: true },
    });
    expect(result).toMatchObject({
      ok: true,
      usageReported: true,
      finishReason: "stop",
      reasoningSeparated: true,
      toolCallOk: true,
      suggestions: [],
    });
    expect(result.ttftMs).toBeGreaterThanOrEqual(0);
    // The requests look like Pi's for this compat: system role, max_tokens, no store, the mapped effort.
    const [ping, tool] = server.requests;
    expect(ping?.body).toMatchObject({
      max_tokens: 32,
      reasoning_effort: "low",
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(ping?.body).not.toHaveProperty("store");
    expect(ping?.messages[0]?.role).toBe("system");
    expect(tool?.body).toMatchObject({ reasoning_effort: "none" });
    expect(tool?.tools?.[0]?.function?.name).toBe("get_weather");
  });

  it("turns rejected parameters and missing stream fields into suggestions (never applied)", async () => {
    const server = await mock();
    server.enqueue(
      [httpError(400, { error: { message: "Unrecognized request argument supplied: max_completion_tokens" } })],
      [text("ready"), noFinish()],
      [text("I cannot call tools."), finish("stop")],
    );
    // No compat at all: Pi 1.0.2's defaults for an unknown URL (store, max_completion_tokens).
    const result = await deepCheck({ baseUrl: server.baseUrl, modelId: "mock-model" });
    expect(server.requests[0]?.body).toMatchObject({ store: false, max_completion_tokens: 32 });
    expect(server.requests[1]?.body).toMatchObject({ max_tokens: 32 });
    expect(result.suggestions).toEqual([
      { field: "maxTokensField", value: "max_tokens", reason: "max-completion-tokens-rejected" },
      { field: "supportsFinishReason", value: false, reason: "no-finish-reason" },
    ]);
    expect(result.toolCallOk).toBe(false);
    expect(result.ok).toBe(false);
  });

  it("reports thinking that arrives inside the answer", async () => {
    const server = await mock();
    server.enqueue([text("<think>hmm</think>ready")], [toolCall("get_weather", { city: "Tokyo" })]);
    const result = await deepCheck({
      baseUrl: server.baseUrl,
      modelId: "mock-model",
      reasoning: true,
      compat: { ...LLAMA_COMPAT, supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" },
    });
    expect(result.reasoningSeparated).toBe(false);
    expect(server.requests[0]?.body).toMatchObject({ chat_template_kwargs: { enable_thinking: true } });
    expect(server.requests[1]?.body).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
  });

  it("reports an HTTP failure", async () => {
    const server = await mock();
    server.enqueue([httpError(500, { error: { message: "CUDA out of memory" } })]);
    const result = await deepCheck({ baseUrl: server.baseUrl, modelId: "m", compat: LLAMA_COMPAT });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("CUDA out of memory");
  });
});

describe("helpers", () => {
  it("follows Pi 1.0.2's defaults for unknown URLs", () => {
    expect(effectiveCompat(undefined)).toMatchObject({
      supportsStore: true,
      supportsDeveloperRole: false,
      maxTokensField: "max_completion_tokens",
    });
    expect(effectiveCompat(LLAMA_COMPAT)).toMatchObject({ supportsStore: false, maxTokensField: "max_tokens" });
  });

  it("resolves keys without running commands", () => {
    const env = { MY_KEY: "abc" };
    expect(resolveApiKey("$MY_KEY", env)).toBe("abc");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Pi's `${NAME}` reference syntax, not a template.
    expect(resolveApiKey("${MY_KEY}", env)).toBe("abc");
    expect(resolveApiKey("!security find-generic-password -w", env)).toBeUndefined();
    expect(resolveApiKey("literal", env)).toBe("literal");
    expect(resolveApiKey("$MISSING", env)).toBeUndefined();
  });
});
