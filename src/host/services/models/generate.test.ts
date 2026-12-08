import { API_KEY_REF_REQUIRED, classifyServer, type DetectedModel, type ServerProbe } from "@shared/models";
import { describe, expect, it } from "vitest";
import type { ConfigFileSnapshot } from "../config/apply";
import { parseConfigText, sha256 } from "../config/jsoncEdit";
import {
  driftChanges,
  parseModelsJson,
  proposeAddModels,
  proposeCompatChanges,
  proposeDefaultModel,
  proposeModelEdit,
  proposeModelRemove,
  splitModelKey,
} from "./generate";

function snapshot(text: string | undefined, path = "/agent/models.json"): ConfigFileSnapshot {
  return text === undefined
    ? { path, exists: false, text: "", hash: null }
    : { path, exists: true, text, hash: sha256(text) };
}

/** Anonymized shape of a real llama.cpp single-model server: 64k runtime context on a 1M-context model. */
const LLAMA_PROBE: ServerProbe = {
  origin: "http://127.0.0.1:8002",
  v1Models: {
    status: 200,
    body: {
      object: "list",
      data: [
        {
          id: "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf",
          object: "model",
          owned_by: "llamacpp",
          meta: { n_ctx_train: 1_048_576, n_ctx: 65_536, n_vocab: 151_936 },
        },
      ],
    },
  },
  llamaProps: {
    status: 200,
    body: {
      default_generation_settings: { n_ctx: 65_536, params: { reasoning_format: "deepseek" } },
      chat_template: "{%- if enable_thinking %}…{%- endif %}",
      chat_template_caps: {
        supports_tools: true,
        supports_reasoning_effort: true,
        reasoning_effort_levels: ["none", "low", "medium", "high"],
      },
      modalities: { vision: false },
    },
  },
};

function detected(probe: ServerProbe): DetectedModel[] {
  const c = classifyServer(probe);
  if (c.status !== "ok") throw new Error(`fixture did not classify: ${c.status}`);
  return c.models;
}

describe("proposeAddModels", () => {
  it("creates models.json with a llama.cpp provider from runtime values", () => {
    const result = proposeAddModels({
      file: snapshot(undefined),
      kind: "llamacpp",
      origin: LLAMA_PROBE.origin,
      models: detected(LLAMA_PROBE),
      now: 1,
    });
    expect(result).toMatchObject({ providerId: "llamacpp-8002", existingProvider: false, missingContextWindow: [] });
    const proposal = result.proposal;
    if (!proposal) throw new Error("no proposal");
    expect(proposal).toMatchObject({
      kind: "add-provider",
      baseHash: null,
      before: "",
      followUp: ["refresh-models"],
      target: { kind: "models.json", exists: false },
    });
    expect(proposal.summary.map((s) => s.code)).toEqual(["file-created", "provider-added", "model-added"]);
    const json = JSON.parse(proposal.after);
    expect(json.providers["llamacpp-8002"]).toEqual({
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
          id: "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf",
          reasoning: true,
          input: ["text"],
          // The runtime value, never the 1M trained maximum.
          contextWindow: 65_536,
          maxTokens: 16_384,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          thinkingLevelMap: {
            off: "none",
            minimal: null,
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: null,
            max: null,
          },
          compat: { supportsReasoningEffort: true },
        },
      ],
    });
  });

  it("adds missing models to the user's provider for the same server and keeps everything else", () => {
    const text = `{
  // my llama.cpp through the tunnel
  "providers": {
    "local": {
      "baseUrl": "http://localhost:8002/v1",
      "apiKey": "none",
      "models": [
        { "id": "old-model", "contextWindow": 32768 }
      ]
    }
  }
}
`;
    const result = proposeAddModels({
      file: snapshot(text),
      kind: "llamacpp",
      origin: LLAMA_PROBE.origin,
      models: [
        ...detected(LLAMA_PROBE),
        { id: "old-model", vision: false, reasoning: { mode: "none" }, contextWindow: 8192 },
      ],
    });
    expect(result).toMatchObject({ providerId: "local", existingProvider: true, alreadyConfigured: ["old-model"] });
    const after = result.proposal?.after ?? "";
    expect(result.proposal?.kind).toBe("add-models");
    expect(after.startsWith(text.slice(0, text.indexOf('        { "id": "old-model"')))).toBe(true);
    expect(after).toContain('        { "id": "old-model", "contextWindow": 32768 },\n');
    expect(after).toContain("// my llama.cpp through the tunnel");
    const parsed = parseModelsJson(after);
    if (!parsed.ok) throw new Error("does not parse");
    const provider = parsed.json.providers?.local;
    expect(provider?.baseUrl).toBe("http://localhost:8002/v1");
    expect(provider?.compat).toBeUndefined();
    expect(provider?.models?.map((m) => m.id)).toEqual(["old-model", "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf"]);
  });

  it("returns no proposal when everything is configured already", () => {
    const text =
      '{ "providers": { "local": { "baseUrl": "http://127.0.0.1:8002/v1", "models": [ { "id": "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf" } ] } } }';
    const result = proposeAddModels({
      file: snapshot(text),
      kind: "llamacpp",
      origin: LLAMA_PROBE.origin,
      models: detected(LLAMA_PROBE),
    });
    expect(result.proposal).toBeUndefined();
    expect(result.alreadyConfigured).toHaveLength(1);
  });

  it("never reuses an id that belongs to another server", () => {
    const text = '{ "providers": { "llamacpp-8002": { "baseUrl": "http://10.0.0.9:8002/v1", "models": [] } } }';
    const result = proposeAddModels({
      file: snapshot(text),
      kind: "llamacpp",
      origin: LLAMA_PROBE.origin,
      models: detected(LLAMA_PROBE),
    });
    expect(result.providerId).toBe("llamacpp-8002-2");
    expect(JSON.parse(result.proposal?.after ?? "{}").providers["llamacpp-8002"].baseUrl).toBe(
      "http://10.0.0.9:8002/v1",
    );
  });

  it("asks for a context window it does not know, and uses the one the user typed", () => {
    const model: DetectedModel = {
      id: "m",
      vision: false,
      reasoning: { mode: "none" },
      trainingContextWindow: 131_072,
    };
    const missing = proposeAddModels({
      file: snapshot(undefined),
      kind: "generic",
      origin: "http://127.0.0.1:8000",
      models: [model],
    });
    expect(missing.missingContextWindow).toEqual(["m"]);
    expect(missing.proposal).toBeUndefined();
    const typed = proposeAddModels({
      file: snapshot(undefined),
      kind: "generic",
      origin: "http://127.0.0.1:8000",
      models: [model],
      contextWindows: { m: 8192 },
    });
    const entry = JSON.parse(typed.proposal?.after ?? "{}").providers["compat-8000"];
    expect(entry.models[0]).toMatchObject({ contextWindow: 8192, maxTokens: 2048, reasoning: false });
    expect(entry.compat).toEqual({ supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" });
  });

  it("writes a key reference, not a key", () => {
    const result = proposeAddModels({
      file: snapshot(undefined),
      kind: "vllm",
      origin: "http://gpu-box:8000",
      models: [{ id: "m", vision: false, reasoning: { mode: "none" }, contextWindow: 32768 }],
      apiKeyRef: "$GPU_BOX_KEY",
    });
    expect(result.providerId).toBe("vllm-gpu-box-8000");
    expect(JSON.parse(result.proposal?.after ?? "{}").providers["vllm-gpu-box-8000"].apiKey).toBe("$GPU_BOX_KEY");
  });

  it("refuses a new provider for a server that needs a key unless it says how Pi gets the key", () => {
    const input = {
      file: snapshot(undefined),
      kind: "llamacpp" as const,
      origin: "http://127.0.0.1:8001",
      models: [{ id: "m", vision: false, reasoning: { mode: "none" as const }, contextWindow: 131_072 }],
      keyRequired: true,
    };
    // Before, the entry got the placeholder `none` and every chat request failed with 401.
    for (const apiKeyRef of [undefined, "", "  "]) {
      const refused = proposeAddModels({ ...input, ...(apiKeyRef === undefined ? {} : { apiKeyRef }) });
      expect(refused.proposal).toBeUndefined();
      expect(refused.error).toEqual({ code: "invalid-input", message: API_KEY_REF_REQUIRED });
    }
    const added = proposeAddModels({ ...input, apiKeyRef: "!cat ~/keys/server-key.txt" });
    expect(added.error).toBeUndefined();
    expect(JSON.parse(added.proposal?.after ?? "{}").providers["llamacpp-8001"].apiKey).toBe(
      "!cat ~/keys/server-key.txt",
    );
  });

  it("adds models to a provider that already points at a keyed server without asking for its key again", () => {
    const text =
      '{ "providers": { "gpu": { "baseUrl": "http://127.0.0.1:8001/v1", "apiKey": "$GPU", "models": [] } } }';
    const result = proposeAddModels({
      file: snapshot(text),
      kind: "llamacpp",
      origin: "http://127.0.0.1:8001",
      models: [{ id: "m", vision: false, reasoning: { mode: "none" }, contextWindow: 131_072 }],
      keyRequired: true,
    });
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ providerId: "gpu", existingProvider: true });
    expect(JSON.parse(result.proposal?.after ?? "{}").providers.gpu.apiKey).toBe("$GPU");
  });

  it("refuses a models.json with block comments", () => {
    const result = proposeAddModels({
      file: snapshot('{ /* no */ "providers": {} }'),
      kind: "llamacpp",
      origin: LLAMA_PROBE.origin,
      models: detected(LLAMA_PROBE),
    });
    expect(result.error).toMatchObject({ code: "parse-error", parseError: { code: "block-comment" } });
  });
});

describe("editing configured models", () => {
  const text = `{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "models": [
        {
          "id": "org/model:7b",
          "contextWindow": 65536,
          "maxTokens": 16384,
          "input": ["text"]
        }
      ]
    }
  }
}
`;

  it("splits model keys whose model id has slashes", () => {
    const parsed = parseModelsJson(text);
    expect(parsed.ok && splitModelKey("local/org/model:7b", parsed.json)).toEqual({
      providerId: "local",
      modelId: "org/model:7b",
    });
    expect(splitModelKey("nope")).toBeUndefined();
  });

  it("edits fields in place", () => {
    const outcome = proposeModelEdit({
      file: snapshot(text),
      modelKey: "local/org/model:7b",
      changes: { contextWindow: 32768, vision: true },
    });
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.proposal.after).toContain('"contextWindow": 32768');
    expect(JSON.parse(outcome.proposal.after).providers.local.models[0].input).toEqual(["text", "image"]);
    expect(
      proposeModelEdit({ file: snapshot(text), modelKey: "local/x", changes: { contextWindow: 1 } }),
    ).toMatchObject({ ok: false, code: "not-found" });
    expect(
      proposeModelEdit({ file: snapshot(text), modelKey: "local/org/model:7b", changes: { contextWindow: -1 } }),
    ).toMatchObject({
      ok: false,
      code: "invalid-input",
    });
  });

  it("resolves context drift and lowers maxTokens with it", () => {
    expect(driftChanges({ maxTokens: 16384 }, 8192)).toEqual({ contextWindow: 8192, maxTokens: 2048 });
    expect(driftChanges({ maxTokens: 1000 }, 8192)).toEqual({ contextWindow: 8192 });
  });

  it("removes a model", () => {
    const outcome = proposeModelRemove({ file: snapshot(text), modelKey: "local/org/model:7b" });
    if (!outcome.ok) throw new Error(outcome.code);
    expect(JSON.parse(outcome.proposal.after).providers.local.models).toEqual([]);
    expect(outcome.proposal.kind).toBe("remove-model");
  });

  it("writes compat suggestions to the model", () => {
    const outcome = proposeCompatChanges({
      file: snapshot(text),
      modelKey: "local/org/model:7b",
      suggestions: [
        { field: "maxTokensField", value: "max_tokens" },
        { field: "supportsUsageInStreaming", value: false },
      ],
    });
    if (!outcome.ok) throw new Error(outcome.code);
    expect(JSON.parse(outcome.proposal.after).providers.local.models[0].compat).toEqual({
      maxTokensField: "max_tokens",
      supportsUsageInStreaming: false,
    });
  });

  it("sets the default model in settings.json (strict JSON)", () => {
    const settings = snapshot('{\n  "defaultThinkingLevel": "off"\n}\n', "/agent/settings.json");
    const outcome = proposeDefaultModel({ settingsFile: settings, modelKey: "local/org/model:7b" });
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.proposal.target.kind).toBe("settings.json");
    expect(parseConfigText(outcome.proposal.after, "json")).toEqual({
      ok: true,
      value: { defaultThinkingLevel: "off", defaultProvider: "local", defaultModel: "org/model:7b" },
    });
  });
});
