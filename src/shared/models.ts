// Local model servers: raw probe shapes, classification by response shape, and the rules that turn a
// detected model into a `models.json` entry. Pure data and pure functions; the host does the I/O.
// See docs/design/services.md, "Local model management".

import { defaultMaxTokens } from "./budget";
import { THINKING_LEVELS, type ThinkingLevel } from "./protocol/common";

// ---------------------------------------------------------------------------------------------
// models.json (the subset Pi Atelier reads and writes)
// Source of truth: node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.d.ts
// ---------------------------------------------------------------------------------------------

export type ModelApi =
  | "openai-completions"
  | "openai-responses"
  | "azure-openai-responses"
  | "openai-codex-responses"
  | "anthropic-messages"
  | "bedrock-converse-stream"
  | "google-generative-ai"
  | "google-vertex"
  | "mistral-conversations"
  | "pi-messages";

export type ThinkingFormat =
  | "openai"
  | "openrouter"
  | "together"
  | "baseten"
  | "deepseek"
  | "zai"
  | "qwen"
  | "qwen-chat-template"
  | "chat-template"
  | "string-thinking"
  | "ant-ling";

/** `compat` for `api: "openai-completions"`. Only fields Pi Atelier sets or inspects are typed. */
export interface OpenAiCompat {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsFinishReason?: boolean;
  supportsStrictMode?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?: ThinkingFormat;
  thinkingTokenBudgetField?: "thinking_budget" | "thinking_budget_tokens" | "thinking_token_budget";
  chatTemplateKwargs?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Maps Pi thinking levels to the value sent to the server; `null` marks a level as unsupported. */
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelsJsonModel {
  id: string;
  name?: string;
  api?: ModelApi;
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input?: ("text" | "image")[];
  /** Pi default: 128000. */
  contextWindow?: number;
  /** Pi default: 16384. */
  maxTokens?: number;
  cost?: ModelCost;
  headers?: Record<string, string>;
  /** Merged over the provider's `compat` key by key (Pi's `mergeCompat`). */
  compat?: OpenAiCompat;
  [key: string]: unknown;
}

export interface ModelsJsonProvider {
  name?: string;
  baseUrl?: string;
  api?: ModelApi;
  /** Literal, `$NAME` / `${NAME}`, or a leading `!command`. */
  apiKey?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  compat?: OpenAiCompat;
  models?: ModelsJsonModel[];
  modelOverrides?: Record<string, Partial<Omit<ModelsJsonModel, "id">>>;
  [key: string]: unknown;
}

export interface ModelsJson {
  $schema?: string;
  providers?: Record<string, ModelsJsonProvider>;
  [key: string]: unknown;
}

/** `provider/modelId`, the key Pi uses for `compaction.modelOverrides` and for `--model`. */
export type ModelKey = string;

export function modelKey(providerId: string, modelId: string): ModelKey {
  return `${providerId}/${modelId}`;
}

/** Compat written for llama.cpp servers. Same values as Pi's built-in llama.cpp provider. */
export const LLAMACPP_COMPAT: Readonly<OpenAiCompat> = Object.freeze({
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: "max_tokens",
});

/**
 * Compat written for every other local server. Pi's defaults for an unknown URL assume OpenAI's own
 * API (`developer` role, `store`, `max_completion_tokens`), which local servers reject.
 */
export const GENERIC_LOCAL_COMPAT: Readonly<OpenAiCompat> = Object.freeze({
  supportsStore: false,
  supportsDeveloperRole: false,
  maxTokensField: "max_tokens",
});

export const ZERO_COST: Readonly<ModelCost> = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

// ---------------------------------------------------------------------------------------------
// Raw probe shapes
// ---------------------------------------------------------------------------------------------

export type ProbeFailure = "refused" | "timeout" | "error";

/** Result of one GET. `status` is null when no HTTP response arrived; `body` is set only for parsed JSON. */
export interface HttpProbe<T> {
  status: number | null;
  body?: T;
  failure?: ProbeFailure;
}

export interface OpenAiModelEntry {
  id: string;
  object?: string;
  owned_by?: string;
  /** llama.cpp: runtime and training context sizes. */
  meta?: { n_ctx?: number; n_ctx_train?: number; [key: string]: unknown } | null;
  /** llama.cpp router mode: per-model load state. */
  status?: { value?: string; args?: string[]; [key: string]: unknown };
  /** llama.cpp router mode. */
  architecture?: { input_modalities?: string[]; [key: string]: unknown };
  /** vLLM: served context length. */
  max_model_len?: number;
  [key: string]: unknown;
}

/** `GET /v1/models` */
export interface OpenAiModelsResponse {
  object?: string;
  data?: OpenAiModelEntry[];
  [key: string]: unknown;
}

export interface LlamaCppChatTemplateCaps {
  supports_tools?: boolean;
  supports_tool_calls?: boolean;
  supports_parallel_tool_calls?: boolean;
  supports_reasoning_effort?: boolean;
  reasoning_effort_levels?: string[];
  supports_system_role?: boolean;
  [key: string]: unknown;
}

/** llama.cpp `GET /props` */
export interface LlamaCppProps {
  default_generation_settings?: {
    n_ctx?: number;
    reasoning_format?: string;
    params?: { reasoning_format?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  chat_template?: string;
  chat_template_caps?: LlamaCppChatTemplateCaps;
  modalities?: { vision?: boolean; audio?: boolean; [key: string]: unknown };
  build_info?: string;
  model_path?: string;
  model_alias?: string;
  total_slots?: number;
  [key: string]: unknown;
}

/** Ollama `GET /api/version` */
export interface OllamaVersionResponse {
  version?: string;
}

/** Ollama `GET /api/tags` */
export interface OllamaTagsResponse {
  models?: { name: string; model?: string; size?: number; [key: string]: unknown }[];
}

/** Ollama `POST /api/show` */
export interface OllamaShowResponse {
  capabilities?: string[];
  /** Contains `<architecture>.context_length`: the trained maximum, not the loaded value. */
  model_info?: Record<string, unknown>;
  parameters?: string;
  [key: string]: unknown;
}

/** Ollama `GET /api/ps`: models currently loaded, with the context length actually in use. */
export interface OllamaPsResponse {
  models?: { name: string; model?: string; context_length?: number; [key: string]: unknown }[];
}

export interface LmStudioModel {
  key?: string;
  id?: string;
  type?: string;
  display_name?: string;
  max_context_length?: number;
  loaded_instances?: { id?: string; config?: { context_length?: number; [key: string]: unknown } }[];
  capabilities?: { vision?: boolean; trained_for_tool_use?: boolean; reasoning?: unknown; [key: string]: unknown };
  /** Deprecated `/api/v0/models` field. */
  loaded_context_length?: number;
  [key: string]: unknown;
}

/** LM Studio `GET /api/v1/models`. The list key differs between versions, so both are accepted. */
export interface LmStudioModelsResponse {
  models?: LmStudioModel[];
  data?: LmStudioModel[];
}

/** vLLM `GET /version` */
export interface VllmVersionResponse {
  version?: string;
}

/** Everything the host collected from one endpoint. Stage 1 is `v1Models`; the rest is stage 2. */
export interface ServerProbe {
  /** Scheme, host and port without a trailing slash and without `/v1`, e.g. `http://127.0.0.1:8080`. */
  origin: string;
  v1Models: HttpProbe<OpenAiModelsResponse>;
  llamaProps?: HttpProbe<LlamaCppProps>;
  /**
   * llama.cpp router mode: `GET /props?model=<id>` of each loaded model, keyed by model id (as Pi's own llama.cpp
   * provider reads them). The bare `/props` of a router describes the router, not a model.
   */
  llamaModelProps?: Record<string, HttpProbe<LlamaCppProps>>;
  ollamaVersion?: HttpProbe<OllamaVersionResponse>;
  ollamaTags?: HttpProbe<OllamaTagsResponse>;
  ollamaPs?: HttpProbe<OllamaPsResponse>;
  /** Keyed by model name. */
  ollamaShow?: Record<string, HttpProbe<OllamaShowResponse>>;
  lmStudioModels?: HttpProbe<LmStudioModelsResponse>;
  vllmVersion?: HttpProbe<VllmVersionResponse>;
}

// ---------------------------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------------------------

export type ServerKind = "llamacpp" | "ollama" | "lmstudio" | "vllm" | "generic";

export type ReasoningDetection =
  /** No sign of a reasoning mode. */
  | { mode: "none" }
  /** The server accepts `reasoning_effort` with these values (llama.cpp `chat_template_caps`). */
  | { mode: "effort"; levels: string[] }
  /** The chat template has an `enable_thinking` switch. */
  | { mode: "chat-template" }
  /** The server says the model can reason, but the wire format has not been verified. */
  | { mode: "unverified" };

export type ContextWindowSource = "runtime" | "loaded-instance" | "user";

export interface DetectedModel {
  id: string;
  name?: string;
  /** Context length in effect right now. Undefined means the user has to supply it. */
  contextWindow?: number;
  contextWindowSource?: ContextWindowSource;
  /** Trained maximum. Shown for information; never written without the user choosing it. */
  trainingContextWindow?: number;
  /** False when the server lists the model but has not loaded it. Undefined when unknown. */
  loaded?: boolean;
  vision: boolean;
  /** Tool calling support as reported by the server. Undefined when unknown. */
  tools?: boolean;
  reasoning: ReasoningDetection;
}

export type ModelWarningCode =
  /** llama.cpp runs with `reasoning_format: none`: thinking may arrive inside `content`, which Pi does not parse. */
  | "reasoning-in-content"
  /** Reasoning support is reported but unverified: the entry is generated with `reasoning: false`. */
  | "reasoning-unverified"
  /** No runtime context length is available: the user must enter one. */
  | "context-unknown"
  /** llama.cpp router mode: Pi's built-in llama.cpp provider is an alternative. */
  | "router-mode"
  /** The model is listed but not loaded, so runtime values are missing. */
  | "model-not-loaded"
  /** The server reports that the model's template does not support tool calls. */
  | "no-tool-support";

export interface ModelWarning {
  code: ModelWarningCode;
  modelId?: string;
}

export type ServerClassification =
  /** Nothing answered (connection refused or timed out). */
  | { status: "absent" }
  /** Something answered 401/403: probe again with a key. */
  | { status: "needs-key" }
  /** Something answered, but it is not an OpenAI-compatible model server. */
  | { status: "not-model-server"; httpStatus: number | null }
  | { status: "ok"; kind: ServerKind; router: boolean; models: DetectedModel[]; warnings: ModelWarning[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function ok<T>(probe: HttpProbe<T> | undefined): T | undefined {
  return probe && probe.status === 200 ? probe.body : undefined;
}

function isLlamaProps(props: LlamaCppProps | undefined): props is LlamaCppProps {
  return isRecord(props) && (isRecord(props.default_generation_settings) || isRecord(props.chat_template_caps));
}

function lmStudioList(body: LmStudioModelsResponse | undefined): LmStudioModel[] | undefined {
  if (!isRecord(body)) return undefined;
  const list = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : undefined;
  return list?.some((m) => isRecord(m) && Array.isArray(m.loaded_instances)) ? list : undefined;
}

function llamaReasoning(props: LlamaCppProps | undefined): ReasoningDetection {
  const caps = props?.chat_template_caps;
  const levels = Array.isArray(caps?.reasoning_effort_levels)
    ? caps.reasoning_effort_levels.filter((l): l is string => typeof l === "string")
    : [];
  if (caps?.supports_reasoning_effort === true && levels.length > 0) return { mode: "effort", levels };
  if (typeof props?.chat_template === "string" && props.chat_template.includes("enable_thinking")) {
    return { mode: "chat-template" };
  }
  return { mode: "none" };
}

/** A `/props` answer that describes one loaded model (its template or its generation settings). */
function describesModel(props: LlamaCppProps | undefined): props is LlamaCppProps {
  if (!isRecord(props)) return false;
  return (
    isRecord(props.default_generation_settings) ||
    isRecord(props.chat_template_caps) ||
    typeof props.chat_template === "string"
  );
}

/**
 * The `/props` that describes `entry`: in router mode its own `/props?model=<id>`; a router-shaped server that
 * lists one model and whose bare `/props` describes a model (a llama.cpp-compatible router server that copies
 * llama.cpp's router fields but serves one model) uses that; a single-model server always uses the bare `/props`.
 */
function propsFor(
  entry: OpenAiModelEntry,
  entries: readonly OpenAiModelEntry[],
  props: LlamaCppProps | undefined,
  modelProps: Record<string, LlamaCppProps | undefined>,
  router: boolean,
): LlamaCppProps | undefined {
  if (!router) return entries.length === 1 ? props : undefined;
  const own = modelProps[entry.id];
  if (describesModel(own)) return own;
  return entries.length === 1 && describesModel(props) ? props : undefined;
}

function classifyLlamaCpp(
  entries: OpenAiModelEntry[],
  props: LlamaCppProps | undefined,
  router: boolean,
  modelProps: Record<string, LlamaCppProps | undefined> = {},
): { models: DetectedModel[]; warnings: ModelWarning[] } {
  const warnings: ModelWarning[] = [];
  if (router) warnings.push({ code: "router-mode" });

  const models = entries.map((entry): DetectedModel => {
    const loaded = router ? entry.status?.value === "loaded" : true;
    // Only a /props that describes this very model says anything about its template, context and modalities.
    const own = propsFor(entry, entries, props, modelProps, router);
    const settings = own?.default_generation_settings;
    const reasoningFormat = settings?.params?.reasoning_format ?? settings?.reasoning_format;
    const caps = own?.chat_template_caps;
    const runtime = positiveInt(settings?.n_ctx) ?? positiveInt(entry.meta?.n_ctx);
    const reasoning: ReasoningDetection = own ? llamaReasoning(own) : { mode: "none" };
    const vision = own?.modalities?.vision === true || entry.architecture?.input_modalities?.includes("image") === true;
    const tools = own ? (caps?.supports_tools ?? caps?.supports_tool_calls) : undefined;

    const model: DetectedModel = { id: entry.id, vision, reasoning, loaded };
    if (runtime !== undefined) {
      model.contextWindow = runtime;
      model.contextWindowSource = "runtime";
    }
    const training = positiveInt(entry.meta?.n_ctx_train);
    if (training !== undefined) model.trainingContextWindow = training;
    if (typeof tools === "boolean") model.tools = tools;

    if (!loaded) warnings.push({ code: "model-not-loaded", modelId: entry.id });
    else if (runtime === undefined) warnings.push({ code: "context-unknown", modelId: entry.id });
    if (tools === false) warnings.push({ code: "no-tool-support", modelId: entry.id });
    if (reasoning.mode !== "none" && reasoningFormat === "none") {
      warnings.push({ code: "reasoning-in-content", modelId: entry.id });
    }
    return model;
  });
  return { models, warnings };
}

function ollamaTrainingContext(show: OllamaShowResponse | undefined): number | undefined {
  if (!isRecord(show?.model_info)) return undefined;
  for (const [key, value] of Object.entries(show.model_info)) {
    if (key.endsWith(".context_length")) return positiveInt(value);
  }
  return undefined;
}

function classifyOllama(
  probe: ServerProbe,
  entries: OpenAiModelEntry[],
): { models: DetectedModel[]; warnings: ModelWarning[] } {
  const warnings: ModelWarning[] = [];
  const tags = ok(probe.ollamaTags)?.models;
  const names = Array.isArray(tags) && tags.length > 0 ? tags.map((t) => t.name) : entries.map((e) => e.id);
  const running = new Map<string, number | undefined>();
  for (const m of ok(probe.ollamaPs)?.models ?? []) running.set(m.name, positiveInt(m.context_length));

  const models = names.map((name): DetectedModel => {
    const show = ok(probe.ollamaShow?.[name]);
    const caps = Array.isArray(show?.capabilities) ? show.capabilities : undefined;
    const loaded = running.has(name);
    const runtime = running.get(name);
    const model: DetectedModel = {
      id: name,
      vision: caps?.includes("vision") === true,
      reasoning: caps?.includes("thinking") ? { mode: "unverified" } : { mode: "none" },
      loaded,
    };
    if (runtime !== undefined) {
      model.contextWindow = runtime;
      model.contextWindowSource = "runtime";
    }
    const training = ollamaTrainingContext(show);
    if (training !== undefined) model.trainingContextWindow = training;
    if (caps) model.tools = caps.includes("tools");

    if (runtime === undefined) warnings.push({ code: loaded ? "context-unknown" : "model-not-loaded", modelId: name });
    if (model.tools === false) warnings.push({ code: "no-tool-support", modelId: name });
    if (model.reasoning.mode === "unverified") warnings.push({ code: "reasoning-unverified", modelId: name });
    return model;
  });
  return { models, warnings };
}

function classifyLmStudio(list: LmStudioModel[]): { models: DetectedModel[]; warnings: ModelWarning[] } {
  const warnings: ModelWarning[] = [];
  const models: DetectedModel[] = [];
  for (const entry of list) {
    const id = entry.key ?? entry.id;
    if (typeof id !== "string" || id === "") continue;
    if (typeof entry.type === "string" && entry.type !== "llm" && entry.type !== "vlm") continue;
    const instance = entry.loaded_instances?.[0];
    const loadedCtx = positiveInt(instance?.config?.context_length) ?? positiveInt(entry.loaded_context_length);
    const loaded = (entry.loaded_instances?.length ?? 0) > 0 || loadedCtx !== undefined;
    const model: DetectedModel = {
      id,
      vision: entry.capabilities?.vision === true,
      reasoning: entry.capabilities?.reasoning ? { mode: "unverified" } : { mode: "none" },
      loaded,
    };
    if (typeof entry.display_name === "string") model.name = entry.display_name;
    if (loadedCtx !== undefined) {
      model.contextWindow = loadedCtx;
      model.contextWindowSource = "loaded-instance";
    }
    const training = positiveInt(entry.max_context_length);
    if (training !== undefined) model.trainingContextWindow = training;
    if (typeof entry.capabilities?.trained_for_tool_use === "boolean")
      model.tools = entry.capabilities.trained_for_tool_use;

    if (loadedCtx === undefined) warnings.push({ code: loaded ? "context-unknown" : "model-not-loaded", modelId: id });
    if (model.tools === false) warnings.push({ code: "no-tool-support", modelId: id });
    if (model.reasoning.mode === "unverified") warnings.push({ code: "reasoning-unverified", modelId: id });
    models.push(model);
  }
  return { models, warnings };
}

function classifyPlain(
  entries: OpenAiModelEntry[],
  vllm: boolean,
): { models: DetectedModel[]; warnings: ModelWarning[] } {
  const warnings: ModelWarning[] = [];
  const models = entries.map((entry): DetectedModel => {
    const model: DetectedModel = { id: entry.id, vision: false, reasoning: { mode: "none" } };
    const ctx = vllm ? positiveInt(entry.max_model_len) : undefined;
    if (ctx !== undefined) {
      model.contextWindow = ctx;
      model.contextWindowSource = "runtime";
    } else {
      warnings.push({ code: "context-unknown", modelId: entry.id });
    }
    return model;
  });
  return { models, warnings };
}

/**
 * Decide what answered at an endpoint, from the shape of its responses. Port numbers are never
 * used: a web app on port 8000 is not vLLM, and llama.cpp does not always listen on 8080.
 *
 * Stage 1 (`/v1/models`): no response → absent; 401/403 → needs-key; 200 with a `data` array of
 * objects with string ids → OpenAI-compatible; anything else → not a model server.
 * Stage 2: `/props` with `default_generation_settings` or `chat_template_caps` → llama.cpp (router
 * mode when entries carry `status.value`); `/api/version` → Ollama; `/api/v1/models` with
 * `loaded_instances` → LM Studio; `/version` plus `max_model_len` → vLLM; otherwise generic.
 */
export function classifyServer(probe: ServerProbe): ServerClassification {
  const first = probe.v1Models;
  if (first.status === null) return { status: "absent" };
  if (first.status === 401 || first.status === 403) return { status: "needs-key" };
  const data = first.status === 200 && isRecord(first.body) ? first.body.data : undefined;
  if (!Array.isArray(data)) return { status: "not-model-server", httpStatus: first.status };
  const entries = data.filter((e): e is OpenAiModelEntry => isRecord(e) && typeof e.id === "string" && e.id !== "");
  if (entries.length !== data.length) return { status: "not-model-server", httpStatus: first.status };

  const props = ok(probe.llamaProps);
  const router = entries.some((e) => isRecord(e.status) && typeof e.status.value === "string");
  if (isLlamaProps(props) || router) {
    const modelProps: Record<string, LlamaCppProps | undefined> = {};
    for (const [id, answer] of Object.entries(probe.llamaModelProps ?? {})) modelProps[id] = ok(answer);
    const { models, warnings } = classifyLlamaCpp(entries, props, router, modelProps);
    return { status: "ok", kind: "llamacpp", router, models, warnings };
  }
  if (typeof ok(probe.ollamaVersion)?.version === "string") {
    return { status: "ok", kind: "ollama", router: false, ...classifyOllama(probe, entries) };
  }
  const lmStudio = lmStudioList(ok(probe.lmStudioModels));
  if (lmStudio) return { status: "ok", kind: "lmstudio", router: false, ...classifyLmStudio(lmStudio) };
  const vllm =
    typeof ok(probe.vllmVersion)?.version === "string" &&
    entries.some((e) => positiveInt(e.max_model_len) !== undefined);
  return { status: "ok", kind: vllm ? "vllm" : "generic", router: false, ...classifyPlain(entries, vllm) };
}

// ---------------------------------------------------------------------------------------------
// URLs and provider ids
// ---------------------------------------------------------------------------------------------

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(host) || host.endsWith(".localhost");
}

function parseUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** `http://host:port` for an endpoint or base URL (drops the path, so `/v1` goes away). Undefined when invalid. */
export function originOf(urlOrBase: string): string | undefined {
  const url = parseUrl(urlOrBase.trim());
  return url ? `${url.protocol}//${url.host}` : undefined;
}

/** The `baseUrl` written to models.json for a server origin. */
export function inferenceBaseUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/v1`;
}

/** Comparison key for "is this the same server": `localhost` and `127.0.0.1` are treated as equal. */
export function endpointKey(urlOrBase: string): string | undefined {
  const url = parseUrl(urlOrBase.trim());
  if (!url) return undefined;
  const host = isLoopbackHostname(url.hostname) ? "127.0.0.1" : url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${host}:${port}`;
}

const KIND_SLUG: Record<ServerKind, string> = {
  llamacpp: "llamacpp",
  ollama: "ollama",
  lmstudio: "lmstudio",
  vllm: "vllm",
  generic: "compat",
};

/**
 * Provider id for a generated entry: `<kind>-<port>` on loopback (`llamacpp-8002`), otherwise
 * `<kind>-<host>-<port>`. Existing providers are never renamed.
 */
export function providerIdFor(kind: ServerKind, baseUrl: string): string {
  const slug = KIND_SLUG[kind];
  const url = parseUrl(baseUrl.trim());
  if (!url) return slug;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  if (isLoopbackHostname(url.hostname)) return `${slug}-${port}`;
  const host = url.hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug}-${host}-${port}`;
}

/** Ids of existing providers that point at the same server as `origin`. */
export function findProvidersByEndpoint(json: ModelsJson, origin: string): string[] {
  const key = endpointKey(origin);
  if (!key || !isRecord(json.providers)) return [];
  return Object.entries(json.providers)
    .filter(([, provider]) => typeof provider?.baseUrl === "string" && endpointKey(provider.baseUrl) === key)
    .map(([id]) => id);
}

// ---------------------------------------------------------------------------------------------
// Entry generation
// ---------------------------------------------------------------------------------------------

/** Placeholder keys for servers that ignore authentication. Pi lists a model only when a key resolves. */
const DUMMY_API_KEY: Record<ServerKind, string> = {
  llamacpp: "none",
  ollama: "ollama",
  lmstudio: "lm-studio",
  vllm: "none",
  generic: "none",
};

/** Thinking level map for a server that takes `reasoning_effort` with the given values. */
export function thinkingLevelMapForEffortLevels(levels: readonly string[]): ThinkingLevelMap {
  const has = (level: string) => levels.includes(level);
  const map: ThinkingLevelMap = {};
  for (const level of THINKING_LEVELS) {
    if (level === "off") map.off = has("none") ? "none" : has("off") ? "off" : null;
    else map[level] = has(level) ? level : null;
  }
  return map;
}

/** Thinking level map for an on/off chat-template switch. Same as Pi's built-in llama.cpp provider. */
export const CHAT_TEMPLATE_THINKING_LEVEL_MAP: Readonly<ThinkingLevelMap> = Object.freeze({
  off: "off",
  minimal: null,
  low: null,
  medium: "medium",
  high: null,
  xhigh: null,
  max: null,
});

export interface GenerateProviderInput {
  kind: ServerKind;
  /** `http://host:port`, as in `ServerProbe.origin`. */
  origin: string;
  /** The models the user selected. */
  models: DetectedModel[];
  /** Context windows the user typed in, by model id. They win over detected values. */
  contextWindowOverrides?: Record<string, number>;
  /** `$NAME`, `!command` or a literal, for servers that need a key. Omit for keyless servers. */
  apiKeyRef?: string;
  /** Overrides the generated provider id. */
  providerId?: string;
}

export interface GeneratedProvider {
  providerId: string;
  provider: ModelsJsonProvider;
  warnings: ModelWarning[];
  /** Models left out because no context window is known. Ask the user, then generate again. */
  missingContextWindow: string[];
}

/**
 * Turn detected models into a `models.json` provider entry.
 *
 * - `contextWindow`: user value, else the runtime / loaded-instance value. The trained maximum is
 *   never used silently, so a model without a runtime value is reported in `missingContextWindow`.
 * - `maxTokens`: min(16384, floor(W / 4)).
 * - `compat`: `LLAMACPP_COMPAT` for llama.cpp, `GENERIC_LOCAL_COMPAT` otherwise; reasoning flags go
 *   on the model because they differ per model (Pi merges model compat over provider compat).
 * - Reasoning, in order: `reasoning_effort` levels → `reasoning: true`, `supportsReasoningEffort`,
 *   a level map limited to the server's levels; `enable_thinking` template → `qwen-chat-template`;
 *   otherwise `reasoning: false` (also for unverified reports, with a warning).
 */
export function generateProviderEntry(input: GenerateProviderInput): GeneratedProvider {
  const baseUrl = inferenceBaseUrl(input.origin);
  const warnings: ModelWarning[] = [];
  const missingContextWindow: string[] = [];
  const models: ModelsJsonModel[] = [];

  for (const detected of input.models) {
    const override = positiveInt(input.contextWindowOverrides?.[detected.id]);
    const contextWindow = override ?? detected.contextWindow;
    if (contextWindow === undefined) {
      missingContextWindow.push(detected.id);
      warnings.push({ code: "context-unknown", modelId: detected.id });
      continue;
    }
    const model: ModelsJsonModel = {
      id: detected.id,
      ...(detected.name ? { name: detected.name } : {}),
      reasoning: false,
      input: detected.vision ? ["text", "image"] : ["text"],
      contextWindow,
      maxTokens: defaultMaxTokens(contextWindow),
      cost: { ...ZERO_COST },
    };
    if (detected.reasoning.mode === "effort") {
      model.reasoning = true;
      model.thinkingLevelMap = thinkingLevelMapForEffortLevels(detected.reasoning.levels);
      model.compat = { supportsReasoningEffort: true };
    } else if (detected.reasoning.mode === "chat-template") {
      model.reasoning = true;
      model.thinkingLevelMap = { ...CHAT_TEMPLATE_THINKING_LEVEL_MAP };
      model.compat = { supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" };
    } else if (detected.reasoning.mode === "unverified") {
      warnings.push({ code: "reasoning-unverified", modelId: detected.id });
    }
    if (detected.tools === false) warnings.push({ code: "no-tool-support", modelId: detected.id });
    models.push(model);
  }

  const provider: ModelsJsonProvider = {
    baseUrl,
    api: "openai-completions",
    apiKey: input.apiKeyRef ?? DUMMY_API_KEY[input.kind],
    compat: { ...(input.kind === "llamacpp" ? LLAMACPP_COMPAT : GENERIC_LOCAL_COMPAT) },
    models,
  };
  return {
    providerId: input.providerId ?? providerIdFor(input.kind, baseUrl),
    provider,
    warnings,
    missingContextWindow,
  };
}

// ---------------------------------------------------------------------------------------------
// Reading models.json for display
// ---------------------------------------------------------------------------------------------

export interface ConfiguredModel {
  key: ModelKey;
  providerId: string;
  modelId: string;
  name?: string;
  baseUrl?: string;
  api?: string;
  /** Declared value. Undefined means Pi's default of 128000 applies. */
  contextWindow?: number;
  maxTokens?: number;
  reasoning: boolean;
  vision: boolean;
  /** The base URL points at this machine. */
  local: boolean;
}

/** Flatten the `providers[].models[]` of a parsed models.json. Malformed entries are skipped. */
export function listConfiguredModels(json: ModelsJson): ConfiguredModel[] {
  const out: ConfiguredModel[] = [];
  if (!isRecord(json.providers)) return out;
  for (const [providerId, provider] of Object.entries(json.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model) || typeof model.id !== "string") continue;
      const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl : provider.baseUrl;
      const host = typeof baseUrl === "string" ? parseUrl(baseUrl)?.hostname : undefined;
      const entry: ConfiguredModel = {
        key: modelKey(providerId, model.id),
        providerId,
        modelId: model.id,
        reasoning: model.reasoning === true,
        vision: Array.isArray(model.input) && model.input.includes("image"),
        local: host !== undefined && isLoopbackHostname(host),
      };
      if (typeof model.name === "string") entry.name = model.name;
      if (typeof baseUrl === "string") entry.baseUrl = baseUrl;
      const api = model.api ?? provider.api;
      if (typeof api === "string") entry.api = api;
      const ctx = positiveInt(model.contextWindow);
      if (ctx !== undefined) entry.contextWindow = ctx;
      const max = positiveInt(model.maxTokens);
      if (max !== undefined) entry.maxTokens = max;
      out.push(entry);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Health and tuning
// ---------------------------------------------------------------------------------------------

/** Result of the light check (`/health` or `/v1/models`, 1.5 s budget). */
export type ModelHealth =
  | { state: "unknown" }
  | { state: "ok"; checkedAt: number; latencyMs?: number }
  /** No answer. For tunneled endpoints the UI suggests checking the tunnel. */
  | { state: "unreachable"; checkedAt: number }
  /** The server answered but is still loading the model (llama.cpp `/health` 503). */
  | { state: "loading"; checkedAt: number }
  /**
   * The server refused the key Pi sends (the models.json `apiKey`), or, with `key`, Pi cannot get that key at all
   * (Pi then does not offer the model).
   */
  | { state: "auth-failed"; checkedAt: number; key?: ModelKeyProblem }
  /** The server runs a different context length than models.json declares. */
  | { state: "ctx-drift"; checkedAt: number; configured: number; actual: number };

export type ModelHealthState = ModelHealth["state"];

/**
 * Error detail (`invalid-input`) of adding models from a server that needs a key to a new provider without saying
 * how Pi gets the key (`$NAME` or `!command`): the entry would get a placeholder key that the server refuses.
 */
export const API_KEY_REF_REQUIRED = "api-key-ref-required";

/** Why Pi cannot resolve a models.json `apiKey`: variables missing from its environment, or a failed `!command`. */
export type ModelKeyProblem = { kind: "env-unset"; names: string[] } | { kind: "command-failed" };

/** True when the configured context window no longer matches what the server reports. */
export function hasContextDrift(configured: number | undefined, actual: number | undefined): boolean {
  return configured !== undefined && actual !== undefined && configured !== actual;
}

/** A compat change suggested by the deep check. Never applied without consent. */
export interface CompatSuggestion {
  field: keyof OpenAiCompat & string;
  value: unknown;
  /** Stable reason code, localized by the UI. */
  reason:
    | "no-usage-in-stream"
    | "no-finish-reason"
    | "reasoning-in-content"
    | "reasoning-effort-rejected"
    | "developer-role-rejected"
    | "max-completion-tokens-rejected";
}

/** Result of the manual deep check: one short streamed completion and one tool call. Uses the GPU. */
export interface ModelDeepCheck {
  checkedAt: number;
  ok: boolean;
  ttftMs?: number;
  tokensPerSecond?: number;
  usageReported?: boolean;
  finishReason?: string;
  /** Thinking arrived in `reasoning_content` / `reasoning`, not inside `content`. */
  reasoningSeparated?: boolean;
  toolCallOk?: boolean;
  error?: string;
  suggestions: CompatSuggestion[];
}

/** Where a compaction tuning is stored. */
export type TuningScope =
  /** `compaction.modelOverrides` in `~/.pi/agent/settings.json`: also affects the Pi CLI. */
  | "pi-settings"
  /** Applied by the guard extension inside Pi Atelier sessions only; no file changes. */
  | "session-only";

/** Offer to size compaction for a small context window. Built from `compactionBudget()`. */
export interface CompactionTuning {
  modelKey: ModelKey;
  contextWindow: number;
  current: { reserveTokens: number; keepRecentTokens: number };
  proposed: { reserveTokens: number; keepRecentTokens: number };
}
