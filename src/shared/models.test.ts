import { describe, expect, it } from "vitest";
import {
  CHAT_TEMPLATE_THINKING_LEVEL_MAP,
  classifyServer,
  endpointKey,
  findProvidersByEndpoint,
  GENERIC_LOCAL_COMPAT,
  generateProviderEntry,
  type HttpProbe,
  hasContextDrift,
  inferenceBaseUrl,
  LLAMACPP_COMPAT,
  type LlamaCppProps,
  listConfiguredModels,
  type ModelsJson,
  type OpenAiModelsResponse,
  originOf,
  providerIdFor,
  type ServerProbe,
  thinkingLevelMapForEffortLevels,
} from "./models";

const ok = <T>(body: T): HttpProbe<T> => ({ status: 200, body });
const notFound = <T>(): HttpProbe<T> => ({ status: 404, body: { detail: "Not Found" } as T });
const refused = <T>(): HttpProbe<T> => ({ status: null, failure: "refused" });

// Anonymized from a llama.cpp single-model server reached through an SSH tunnel.
const llamaSingleModels: OpenAiModelsResponse = {
  object: "list",
  data: [
    {
      id: "example-reasoner-mini",
      object: "model",
      owned_by: "llamacpp",
      meta: { n_ctx: 65536, n_ctx_train: 1048576, n_params: 4_000_000_000 },
    },
  ],
};
const llamaSingleProps: LlamaCppProps = {
  default_generation_settings: { n_ctx: 65536, params: { reasoning_format: "none" } },
  chat_template: "{{ bos_token }}{% for message in messages %}…{% endfor %}",
  chat_template_caps: {
    supports_tools: true,
    supports_tool_calls: true,
    supports_parallel_tool_calls: true,
    supports_reasoning_effort: true,
    reasoning_effort_levels: ["none", "minimal", "low", "medium", "high", "max"],
    supports_system_role: true,
  },
  modalities: { vision: true, audio: false },
  build_info: "b0000-deadbeef",
  total_slots: 1,
};

function llamaSingleProbe(): ServerProbe {
  return {
    origin: "http://127.0.0.1:8002",
    v1Models: ok(llamaSingleModels),
    llamaProps: ok(llamaSingleProps),
    ollamaVersion: notFound(),
    lmStudioModels: notFound(),
    vllmVersion: notFound(),
  };
}

describe("classifyServer: stage 1", () => {
  it("reports nothing listening", () => {
    expect(classifyServer({ origin: "http://127.0.0.1:11434", v1Models: refused() })).toEqual({ status: "absent" });
    expect(classifyServer({ origin: "http://127.0.0.1:1234", v1Models: { status: null, failure: "timeout" } })).toEqual(
      {
        status: "absent",
      },
    );
  });

  it("asks for a key on 401 and 403", () => {
    expect(classifyServer({ origin: "http://127.0.0.1:8001", v1Models: { status: 401 } })).toEqual({
      status: "needs-key",
    });
    expect(classifyServer({ origin: "http://127.0.0.1:8001", v1Models: { status: 403 } })).toEqual({
      status: "needs-key",
    });
  });

  it("rejects a JSON API that is not a model server, whatever its port", () => {
    // A FastAPI application on port 8000, the port vLLM uses by default.
    const fastApi: ServerProbe = {
      origin: "http://127.0.0.1:8000",
      v1Models: { status: 404, body: { detail: "Not Found" } as OpenAiModelsResponse },
      llamaProps: notFound(),
      vllmVersion: ok({ version: "1.4.2" }),
    };
    expect(classifyServer(fastApi)).toEqual({ status: "not-model-server", httpStatus: 404 });

    const wrongShape: ServerProbe = {
      origin: "http://127.0.0.1:8000",
      v1Models: ok({ items: [{ name: "booth-a" }] } as OpenAiModelsResponse),
    };
    expect(classifyServer(wrongShape)).toEqual({ status: "not-model-server", httpStatus: 200 });

    const idlessEntries: ServerProbe = {
      origin: "http://127.0.0.1:8000",
      v1Models: ok({ data: [{ title: "not a model" }] } as unknown as OpenAiModelsResponse),
    };
    expect(classifyServer(idlessEntries)).toEqual({ status: "not-model-server", httpStatus: 200 });

    const html: ServerProbe = { origin: "http://127.0.0.1:3000", v1Models: { status: 200 } };
    expect(classifyServer(html)).toEqual({ status: "not-model-server", httpStatus: 200 });
  });
});

describe("classifyServer: llama.cpp", () => {
  it("detects a single-model server on a non-default port", () => {
    const res = classifyServer(llamaSingleProbe());
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.kind).toBe("llamacpp");
    expect(res.router).toBe(false);
    expect(res.models).toEqual([
      {
        id: "example-reasoner-mini",
        vision: true,
        tools: true,
        loaded: true,
        // The runtime value, never the trained maximum.
        contextWindow: 65536,
        contextWindowSource: "runtime",
        trainingContextWindow: 1048576,
        reasoning: { mode: "effort", levels: ["none", "minimal", "low", "medium", "high", "max"] },
      },
    ]);
    // reasoning_format "none": thinking may be mixed into content.
    expect(res.warnings).toEqual([{ code: "reasoning-in-content", modelId: "example-reasoner-mini" }]);
  });

  it("falls back to meta.n_ctx and to the enable_thinking template switch", () => {
    const probe = llamaSingleProbe();
    probe.llamaProps = ok({
      default_generation_settings: {},
      chat_template: "{% if enable_thinking %}<think>{% endif %}",
      chat_template_caps: { supports_tools: false },
    });
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.models[0]).toMatchObject({
      contextWindow: 65536,
      contextWindowSource: "runtime",
      vision: false,
      tools: false,
      reasoning: { mode: "chat-template" },
    });
    expect(res.warnings).toEqual([{ code: "no-tool-support", modelId: "example-reasoner-mini" }]);
  });

  it("does not invent a context window from n_ctx_train", () => {
    const probe = llamaSingleProbe();
    probe.v1Models = ok({ data: [{ id: "m", meta: { n_ctx_train: 131072 } }] });
    probe.llamaProps = ok({ chat_template_caps: {} });
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.models[0]?.contextWindow).toBeUndefined();
    expect(res.models[0]?.trainingContextWindow).toBe(131072);
    expect(res.warnings).toContainEqual({ code: "context-unknown", modelId: "m" });
  });

  it("detects router mode from per-model status", () => {
    const probe: ServerProbe = {
      origin: "http://127.0.0.1:9931",
      v1Models: ok({
        data: [
          {
            id: "a.gguf",
            status: { value: "loaded" },
            meta: { n_ctx: 32768 },
            architecture: { input_modalities: ["text", "image"] },
          },
          { id: "b.gguf", status: { value: "unloaded" } },
        ],
      }),
      llamaProps: notFound(),
    };
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.kind).toBe("llamacpp");
    expect(res.router).toBe(true);
    expect(res.models).toEqual([
      {
        id: "a.gguf",
        vision: true,
        reasoning: { mode: "none" },
        loaded: true,
        contextWindow: 32768,
        contextWindowSource: "runtime",
      },
      { id: "b.gguf", vision: false, reasoning: { mode: "none" }, loaded: false },
    ]);
    expect(res.warnings).toEqual([{ code: "router-mode" }, { code: "model-not-loaded", modelId: "b.gguf" }]);
  });

  const QWEN_TEMPLATE =
    "{%- if enable_thinking is defined and enable_thinking is false %}<think>\n\n</think>{% endif %}";

  it("router mode: each loaded model is described by its own /props?model=<id>, not by the router's", () => {
    const probe: ServerProbe = {
      origin: "http://127.0.0.1:9931",
      v1Models: ok({
        data: [
          { id: "qwen.gguf", status: { value: "loaded" } },
          { id: "gemma.gguf", status: { value: "loaded" } },
        ],
      }),
      // The router's own /props says nothing about a model.
      llamaProps: ok({ role: "router", models_autoload: true }),
      llamaModelProps: {
        "qwen.gguf": ok({
          default_generation_settings: { n_ctx: 65536 },
          chat_template: QWEN_TEMPLATE,
          chat_template_caps: { supports_tools: true },
          modalities: { vision: false },
        }),
        "gemma.gguf": ok({ default_generation_settings: { n_ctx: 8192 }, modalities: { vision: true } }),
      },
    };
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.router).toBe(true);
    expect(res.models).toEqual([
      expect.objectContaining({
        id: "qwen.gguf",
        reasoning: { mode: "chat-template" },
        contextWindow: 65536,
        tools: true,
        vision: false,
      }),
      expect.objectContaining({ id: "gemma.gguf", reasoning: { mode: "none" }, contextWindow: 8192, vision: true }),
    ]);
  });

  it("a router-shaped list with one model whose bare /props describes it uses that /props", () => {
    // A llama.cpp-compatible router server that copies llama.cpp's router fields (status, models_autoload) but
    // serves one model.
    const probe: ServerProbe = {
      origin: "http://localhost:8001",
      v1Models: ok({
        data: [
          {
            id: "local-model",
            status: { value: "loaded" },
            meta: { n_ctx: 131072 },
            architecture: { input_modalities: ["text", "image"] },
          },
        ],
      }),
      llamaProps: ok({
        default_generation_settings: { n_ctx: 131072, params: { temperature: 1 } },
        total_slots: 1,
        chat_template: QWEN_TEMPLATE,
        chat_template_caps: { supports_tools: true, supports_tool_calls: true, supports_preserve_reasoning: true },
        modalities: { vision: true },
        models_autoload: true,
        model_path: "/models/local-model.gguf",
      }),
      llamaModelProps: { "local-model": notFound() },
    };
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.kind).toBe("llamacpp");
    expect(res.models).toEqual([
      {
        id: "local-model",
        vision: true,
        reasoning: { mode: "chat-template" },
        loaded: true,
        tools: true,
        contextWindow: 131072,
        contextWindowSource: "runtime",
      },
    ]);
  });

  it("a router's bare /props is not applied to several models", () => {
    const probe: ServerProbe = {
      origin: "http://127.0.0.1:9931",
      v1Models: ok({
        data: [
          { id: "a.gguf", status: { value: "loaded" } },
          { id: "b.gguf", status: { value: "loaded" } },
        ],
      }),
      llamaProps: ok({ default_generation_settings: { n_ctx: 4096 }, chat_template: QWEN_TEMPLATE }),
    };
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    for (const model of res.models) {
      expect(model.reasoning).toEqual({ mode: "none" });
      expect(model.contextWindow).toBeUndefined();
    }
  });
});

describe("classifyServer: other servers", () => {
  it("detects Ollama and takes the loaded context length from /api/ps", () => {
    const probe: ServerProbe = {
      origin: "http://127.0.0.1:11434",
      v1Models: ok({ data: [{ id: "coder:7b" }, { id: "thinker:14b" }] }),
      llamaProps: notFound(),
      ollamaVersion: ok({ version: "0.19.3" }),
      ollamaTags: ok({ models: [{ name: "coder:7b" }, { name: "thinker:14b" }] }),
      ollamaPs: ok({ models: [{ name: "coder:7b", context_length: 32768 }] }),
      ollamaShow: {
        "coder:7b": ok({ capabilities: ["completion", "tools"], model_info: { "arch.context_length": 131072 } }),
        "thinker:14b": ok({
          capabilities: ["completion", "thinking", "vision"],
          model_info: { "arch.context_length": 40960 },
        }),
      },
    };
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.kind).toBe("ollama");
    expect(res.models).toEqual([
      {
        id: "coder:7b",
        vision: false,
        tools: true,
        loaded: true,
        reasoning: { mode: "none" },
        contextWindow: 32768,
        contextWindowSource: "runtime",
        trainingContextWindow: 131072,
      },
      {
        id: "thinker:14b",
        vision: true,
        tools: false,
        loaded: false,
        reasoning: { mode: "unverified" },
        trainingContextWindow: 40960,
      },
    ]);
    expect(res.warnings).toEqual([
      { code: "model-not-loaded", modelId: "thinker:14b" },
      { code: "no-tool-support", modelId: "thinker:14b" },
      { code: "reasoning-unverified", modelId: "thinker:14b" },
    ]);
  });

  it("detects LM Studio from loaded_instances", () => {
    const probe: ServerProbe = {
      origin: "http://127.0.0.1:1234",
      v1Models: ok({ data: [{ id: "vendor/coder-20b" }, { id: "text-embedder" }] }),
      llamaProps: notFound(),
      ollamaVersion: notFound(),
      lmStudioModels: ok({
        models: [
          {
            key: "vendor/coder-20b",
            type: "llm",
            display_name: "Coder 20B",
            max_context_length: 131072,
            loaded_instances: [{ id: "vendor/coder-20b", config: { context_length: 16384 } }],
            capabilities: { vision: false, trained_for_tool_use: true },
          },
          { key: "text-embedder", type: "embedding", loaded_instances: [] },
          { key: "vendor/idle-9b", type: "llm", max_context_length: 8192, loaded_instances: [] },
        ],
      }),
    };
    const res = classifyServer(probe);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.kind).toBe("lmstudio");
    expect(res.models).toEqual([
      {
        id: "vendor/coder-20b",
        name: "Coder 20B",
        vision: false,
        tools: true,
        loaded: true,
        reasoning: { mode: "none" },
        contextWindow: 16384,
        contextWindowSource: "loaded-instance",
        trainingContextWindow: 131072,
      },
      { id: "vendor/idle-9b", vision: false, loaded: false, reasoning: { mode: "none" }, trainingContextWindow: 8192 },
    ]);
    expect(res.warnings).toEqual([{ code: "model-not-loaded", modelId: "vendor/idle-9b" }]);
  });

  it("detects vLLM only when /version and max_model_len are both present", () => {
    const base: ServerProbe = {
      origin: "http://10.0.0.5:8000",
      v1Models: ok({ data: [{ id: "org/model", max_model_len: 131072 }] }),
      llamaProps: notFound(),
      vllmVersion: ok({ version: "0.20.1" }),
    };
    const res = classifyServer(base);
    if (res.status !== "ok") throw new Error("expected ok");
    expect(res.kind).toBe("vllm");
    expect(res.models[0]).toMatchObject({ contextWindow: 131072, contextWindowSource: "runtime" });

    const generic = classifyServer({ ...base, v1Models: ok({ data: [{ id: "org/model" }] }) });
    if (generic.status !== "ok") throw new Error("expected ok");
    expect(generic.kind).toBe("generic");
    expect(generic.models[0]?.contextWindow).toBeUndefined();
    expect(generic.warnings).toEqual([{ code: "context-unknown", modelId: "org/model" }]);
  });
});

describe("thinkingLevelMapForEffortLevels", () => {
  it("keeps only the levels the server lists and maps off to none", () => {
    expect(thinkingLevelMapForEffortLevels(["none", "minimal", "low", "medium", "high", "max"])).toEqual({
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: "max",
    });
    expect(thinkingLevelMapForEffortLevels(["low", "medium", "high"])).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
  });
});

describe("generateProviderEntry", () => {
  it("writes a llama.cpp entry with effort-based reasoning", () => {
    const res = classifyServer(llamaSingleProbe());
    if (res.status !== "ok") throw new Error("expected ok");
    const generated = generateProviderEntry({ kind: res.kind, origin: "http://127.0.0.1:8002", models: res.models });
    expect(generated.providerId).toBe("llamacpp-8002");
    expect(generated.missingContextWindow).toEqual([]);
    expect(generated.provider).toEqual({
      baseUrl: "http://127.0.0.1:8002/v1",
      api: "openai-completions",
      apiKey: "none",
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsUsageInStreaming: true,
        supportsStrictMode: false,
        maxTokensField: "max_tokens",
      },
      models: [
        {
          id: "example-reasoner-mini",
          reasoning: true,
          thinkingLevelMap: {
            off: "none",
            minimal: "minimal",
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: null,
            max: "max",
          },
          input: ["text", "image"],
          contextWindow: 65536,
          maxTokens: 16384,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: { supportsReasoningEffort: true },
        },
      ],
    });
    // The shared presets are not mutated by generation.
    expect(LLAMACPP_COMPAT).not.toHaveProperty("supportsReasoningEffort");
  });

  it("uses the chat-template switch like Pi's built-in llama.cpp provider", () => {
    const generated = generateProviderEntry({
      kind: "llamacpp",
      origin: "http://127.0.0.1:8080",
      models: [{ id: "q", vision: false, reasoning: { mode: "chat-template" }, contextWindow: 32768 }],
    });
    expect(generated.provider.models?.[0]).toMatchObject({
      reasoning: true,
      thinkingLevelMap: CHAT_TEMPLATE_THINKING_LEVEL_MAP,
      maxTokens: 8192,
      input: ["text"],
      compat: { supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" },
    });
  });

  it("uses the generic preset, a dummy key and reasoning off for other servers", () => {
    const generated = generateProviderEntry({
      kind: "ollama",
      origin: "http://localhost:11434",
      models: [{ id: "thinker:14b", vision: false, reasoning: { mode: "unverified" }, contextWindow: 8192 }],
    });
    expect(generated.providerId).toBe("ollama-11434");
    expect(generated.provider.apiKey).toBe("ollama");
    expect(generated.provider.compat).toEqual({ ...GENERIC_LOCAL_COMPAT });
    expect(generated.provider.models?.[0]).toMatchObject({ reasoning: false, contextWindow: 8192, maxTokens: 2048 });
    expect(generated.provider.models?.[0]).not.toHaveProperty("compat");
    expect(generated.warnings).toEqual([{ code: "reasoning-unverified", modelId: "thinker:14b" }]);
  });

  it("leaves out models without a context window and takes user overrides first", () => {
    const models = [
      {
        id: "known",
        vision: false,
        reasoning: { mode: "none" } as const,
        contextWindow: 65536,
        trainingContextWindow: 262144,
      },
      { id: "unknown", vision: false, reasoning: { mode: "none" } as const, trainingContextWindow: 131072 },
    ];
    const first = generateProviderEntry({
      kind: "generic",
      origin: "https://llm.example.com",
      models,
      apiKeyRef: "$MY_LLM_KEY",
    });
    expect(first.providerId).toBe("compat-llm-example-com-443");
    expect(first.provider.apiKey).toBe("$MY_LLM_KEY");
    expect(first.provider.models?.map((m) => m.id)).toEqual(["known"]);
    expect(first.missingContextWindow).toEqual(["unknown"]);
    expect(first.warnings).toEqual([{ code: "context-unknown", modelId: "unknown" }]);

    const second = generateProviderEntry({
      kind: "generic",
      origin: "https://llm.example.com",
      models,
      contextWindowOverrides: { unknown: 16384, known: 32768 },
      providerId: "my-llm",
    });
    expect(second.providerId).toBe("my-llm");
    expect(second.missingContextWindow).toEqual([]);
    expect(second.provider.models?.map((m) => [m.id, m.contextWindow, m.maxTokens])).toEqual([
      ["known", 32768, 8192],
      ["unknown", 16384, 4096],
    ]);
  });
});

describe("urls and provider ids", () => {
  it("derives ids from the kind and the port, never from a default", () => {
    expect(providerIdFor("llamacpp", "http://127.0.0.1:8002/v1")).toBe("llamacpp-8002");
    expect(providerIdFor("lmstudio", "http://localhost:1234")).toBe("lmstudio-1234");
    expect(providerIdFor("vllm", "http://gpu-box.lan:8000/v1")).toBe("vllm-gpu-box-lan-8000");
    expect(providerIdFor("generic", "http://[::1]/v1")).toBe("compat-80");
    expect(providerIdFor("generic", "not a url")).toBe("compat");
  });

  it("normalizes origins and base URLs", () => {
    expect(originOf("http://127.0.0.1:8080/v1/")).toBe("http://127.0.0.1:8080");
    expect(originOf(" https://llm.example.com/v1 ")).toBe("https://llm.example.com");
    expect(originOf("ftp://x")).toBeUndefined();
    expect(originOf("nonsense")).toBeUndefined();
    expect(inferenceBaseUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/v1");
    expect(endpointKey("http://localhost:8080/v1")).toBe(endpointKey("http://127.0.0.1:8080"));
    expect(endpointKey("http://127.0.0.1:8080")).not.toBe(endpointKey("http://127.0.0.1:8081"));
    expect(endpointKey("https://llm.example.com")).toBe("https://llm.example.com:443");
  });

  it("finds existing providers that point at the same server", () => {
    const json: ModelsJson = {
      providers: {
        local: { baseUrl: "http://127.0.0.1:8080/v1", models: [{ id: "a" }] },
        other: { baseUrl: "http://127.0.0.1:8002/v1", models: [] },
        broken: { models: [] },
      },
    };
    expect(findProvidersByEndpoint(json, "http://localhost:8080")).toEqual(["local"]);
    expect(findProvidersByEndpoint(json, "http://127.0.0.1:9999")).toEqual([]);
    expect(findProvidersByEndpoint({}, "http://127.0.0.1:8080")).toEqual([]);
  });
});

describe("listConfiguredModels", () => {
  it("flattens providers and skips malformed entries", () => {
    const json = {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:8080/v1",
          api: "openai-completions",
          models: [
            {
              id: "bonsai",
              name: "Bonsai (local)",
              reasoning: true,
              input: ["text"],
              contextWindow: 65536,
              maxTokens: 16384,
            },
            { name: "no id" },
            "garbage",
          ],
        },
        remote: { baseUrl: "https://llm.example.com/v1", models: [{ id: "big", input: ["text", "image"] }] },
        empty: {},
      },
    } as unknown as ModelsJson;
    expect(listConfiguredModels(json)).toEqual([
      {
        key: "local/bonsai",
        providerId: "local",
        modelId: "bonsai",
        name: "Bonsai (local)",
        baseUrl: "http://127.0.0.1:8080/v1",
        api: "openai-completions",
        contextWindow: 65536,
        maxTokens: 16384,
        reasoning: true,
        vision: false,
        local: true,
      },
      {
        key: "remote/big",
        providerId: "remote",
        modelId: "big",
        baseUrl: "https://llm.example.com/v1",
        reasoning: false,
        vision: true,
        local: false,
      },
    ]);
    expect(listConfiguredModels({})).toEqual([]);
  });
});

describe("hasContextDrift", () => {
  it("compares only known values", () => {
    expect(hasContextDrift(65536, 32768)).toBe(true);
    expect(hasContextDrift(65536, 65536)).toBe(false);
    expect(hasContextDrift(undefined, 65536)).toBe(false);
    expect(hasContextDrift(65536, undefined)).toBe(false);
  });
});
