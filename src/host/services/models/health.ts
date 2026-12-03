// Model health (docs/design/services.md §3.5).
//
// Public API
//   lightCheck(target, options?)       ≤ 1.5 s: reachable / auth-failed / loading / ctx-drift → ModelHealth
//   deepCheck(target, options?)        on demand only (uses the GPU): one tiny streamed completion and one tool
//                                      call → ModelDeepCheck with CompatSuggestion[] (never applied here)
//   runtimeContextWindow(models, props, modelId)   the context length a server reports for a model
//   effectiveCompat(compat)            Pi 1.0.2's defaults for a local URL, overridden by models.json compat
//   resolveApiKey(value, env, run)     the key Pi sends for a models.json `apiKey`, resolved as Pi does
//                                      (`!command` goes to `run`, which the caller supplies) → ApiKeyResolution
//
// The deep check builds its requests the way Pi's `openai-completions` client would for this model, so a
// parameter the server rejects shows up here first. Each rejection is retried once without the parameter
// and reported as a suggestion.
// No `vscode` import.

import type {
  CompatSuggestion,
  LlamaCppProps,
  ModelDeepCheck,
  ModelHealth,
  ModelKeyProblem,
  OpenAiCompat,
  OpenAiModelsResponse,
  ThinkingLevelMap,
} from "@shared/models";
import { hasContextDrift, originOf } from "@shared/models";
import { type FetchLike, httpJson } from "./probe";

export const LIGHT_CHECK_TIMEOUT_MS = 1_500;
export const DEEP_CHECK_TIMEOUT_MS = 60_000;

export interface HealthTarget {
  /** The model's base URL as in models.json (`…/v1`). */
  baseUrl: string;
  modelId: string;
  /** Bearer key, already resolved. */
  apiKey?: string;
  /** `contextWindow` declared in models.json. */
  configuredContextWindow?: number;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** `-c` / `--ctx-size` in a llama.cpp router entry's arguments. */
function ctxFromArgs(args: unknown): number | undefined {
  if (!Array.isArray(args)) return undefined;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-c" || args[i] === "--ctx-size" || args[i] === "-ctx") return positiveInt(Number(args[i + 1]));
  }
  return undefined;
}

/**
 * The runtime context length a server reports for `modelId`: llama.cpp `/props` (single-model servers ignore
 * the model name, so a one-entry list always matches), `/v1/models` `meta.n_ctx`, router `-c`, vLLM
 * `max_model_len`. Never the trained maximum.
 */
export function runtimeContextWindow(
  models: OpenAiModelsResponse | undefined,
  props: LlamaCppProps | undefined,
  modelId: string,
): number | undefined {
  const entries = Array.isArray(models?.data) ? models.data : [];
  const entry = entries.find((e) => e?.id === modelId) ?? (entries.length === 1 ? entries[0] : undefined);
  const router = entries.some((e) => typeof e?.status?.value === "string");
  if (!router && entries.length <= 1) {
    const fromProps = positiveInt(props?.default_generation_settings?.n_ctx);
    if (fromProps !== undefined) return fromProps;
  }
  if (!entry) return undefined;
  return positiveInt(entry.meta?.n_ctx) ?? ctxFromArgs(entry.status?.args) ?? positiveInt(entry.max_model_len);
}

export interface LightCheckOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

/** At most `timeoutMs` (1.5 s): `/v1/models`, `/health` and `/props` in parallel. */
export async function lightCheck(target: HealthTarget, options: LightCheckOptions = {}): Promise<ModelHealth> {
  const now = options.now ?? Date.now;
  const origin = originOf(target.baseUrl);
  const checkedAt = now();
  if (!origin) return { state: "unreachable", checkedAt };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LIGHT_CHECK_TIMEOUT_MS);
  const common = {
    timeoutMs: options.timeoutMs ?? LIGHT_CHECK_TIMEOUT_MS,
    signal: controller.signal,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(target.apiKey ? { apiKey: target.apiKey } : {}),
  };
  const started = Date.now();
  let latencyMs: number | undefined;
  try {
    const base = target.baseUrl.replace(/\/+$/, "");
    const [models, health, props] = await Promise.all([
      httpJson<OpenAiModelsResponse>(`${base}/models`, common).then((r) => {
        latencyMs = Date.now() - started;
        return r;
      }),
      httpJson<unknown>(`${origin}/health`, common),
      httpJson<LlamaCppProps>(`${origin}/props`, common),
    ]);
    const statuses = [models.status, health.status];
    if (statuses.every((s) => s === null)) return { state: "unreachable", checkedAt };
    if (statuses.some((s) => s === 401 || s === 403)) return { state: "auth-failed", checkedAt };
    if (statuses.some((s) => s === 503)) return { state: "loading", checkedAt };
    const actual = runtimeContextWindow(
      models.status === 200 ? models.body : undefined,
      props.status === 200 ? props.body : undefined,
      target.modelId,
    );
    if (
      target.configuredContextWindow !== undefined &&
      actual !== undefined &&
      hasContextDrift(target.configuredContextWindow, actual)
    ) {
      return { state: "ctx-drift", checkedAt, configured: target.configuredContextWindow, actual };
    }
    return latencyMs === undefined ? { state: "ok", checkedAt } : { state: "ok", checkedAt, latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------------------

/** The key Pi sends (`key` undefined: models.json has no `apiKey`), or why Pi cannot get one. */
export type ApiKeyResolution = { ok: true; key?: string } | { ok: false; problem: ModelKeyProblem };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * Pi's template rules for a value that is not a command (resolve-config-value.js, `parseConfigValueTemplate`):
 * `$NAME` and `${NAME}` come from `env` (an empty value counts as missing), `$$` is `$`, `$!` is `!`, and
 * everything else, including a `$` that starts no name, is literal.
 */
function expandTemplate(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): { text: string; missing: string[] } {
  let text = "";
  const missing: string[] = [];
  const lookup = (name: string) => {
    const found = env[name];
    if (found) text += found;
    else if (!missing.includes(name)) missing.push(name);
  };
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) {
      text += value.slice(index);
      break;
    }
    text += value.slice(index, dollar);
    const next = value[dollar + 1];
    if (next === "$" || next === "!") {
      text += next;
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", dollar + 2);
      if (end < 0) {
        text += "$";
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      if (ENV_NAME.test(name)) lookup(name);
      else text += value.slice(dollar, end + 1);
      index = end + 1;
      continue;
    }
    const name = ENV_NAME_PREFIX.exec(value.slice(dollar + 1))?.[0];
    if (name) {
      lookup(name);
      index = dollar + 1 + name.length;
      continue;
    }
    text += "$";
    index = dollar + 1;
  }
  return { text, missing };
}

/**
 * Resolves a models.json `apiKey` the way Pi does, so a check sends exactly the key Pi will send: `!command`
 * runs through `runCommand` (which returns the trimmed output, or undefined when the command failed); any other
 * value is a template (`expandTemplate`). A missing variable or a failed command means Pi has no key for the
 * provider and does not offer its models.
 */
export async function resolveApiKey(
  value: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  runCommand: (command: string) => Promise<string | undefined>,
): Promise<ApiKeyResolution> {
  if (value === undefined || value === "") return { ok: true };
  if (value.startsWith("!")) {
    const key = await runCommand(value.slice(1));
    return key ? { ok: true, key } : { ok: false, problem: { kind: "command-failed" } };
  }
  const { text, missing } = expandTemplate(value, env);
  if (missing.length > 0) return { ok: false, problem: { kind: "env-unset", names: missing } };
  return text === "" ? { ok: true } : { ok: true, key: text };
}

// ---------------------------------------------------------------------------------------------------------
// Deep check
// ---------------------------------------------------------------------------------------------------------

export interface DeepCheckTarget extends HealthTarget {
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  /** Provider compat merged with model compat (model wins), as in models.json. */
  compat?: OpenAiCompat;
}

export interface EffectiveCompat {
  supportsStore: boolean;
  supportsDeveloperRole: boolean;
  supportsReasoningEffort: boolean;
  supportsUsageInStreaming: boolean;
  supportsFinishReason: boolean;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  thinkingFormat: string;
}

/**
 * Pi 1.0.2's `detectCompat` for a URL it does not recognize (every local server), overridden key by key by
 * the configured compat (node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js).
 */
export function effectiveCompat(compat: OpenAiCompat | undefined): EffectiveCompat {
  return {
    supportsStore: compat?.supportsStore ?? true,
    supportsDeveloperRole: compat?.supportsDeveloperRole ?? false,
    supportsReasoningEffort: compat?.supportsReasoningEffort ?? true,
    supportsUsageInStreaming: compat?.supportsUsageInStreaming ?? true,
    supportsFinishReason: compat?.supportsFinishReason ?? true,
    maxTokensField: compat?.maxTokensField ?? "max_completion_tokens",
    thinkingFormat: compat?.thinkingFormat ?? "openai",
  };
}

interface StreamOutcome {
  status: number | null;
  errorText?: string;
  firstDeltaMs?: number;
  endMs?: number;
  content: string;
  reasoning: string;
  toolCalls: { name: string; arguments: string }[];
  finishReason?: string;
  completionTokens?: number;
  usageSeen: boolean;
  deltaCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function streamChat(
  url: string,
  body: Record<string, unknown>,
  apiKey: string | undefined,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<StreamOutcome> {
  const outcome: StreamOutcome = {
    status: null,
    content: "",
    reasoning: "",
    toolCalls: [],
    usageSeen: false,
    deltaCount: 0,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: controller.signal,
    });
    outcome.status = response.status;
    if (response.status !== 200 || !response.body) {
      outcome.errorText = (await response.text().catch(() => "")).slice(0, 2000);
      return outcome;
    }
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = "";
    const calls = new Map<number, { name: string; arguments: string }>();
    const handle = (payload: string) => {
      if (payload === "[DONE]") return;
      let chunk: Record<string, unknown> | undefined;
      try {
        chunk = asRecord(JSON.parse(payload));
      } catch {
        return;
      }
      if (!chunk) return;
      const usage = asRecord(chunk.usage);
      if (usage) {
        outcome.usageSeen = true;
        const tokens = positiveInt(usage.completion_tokens);
        if (tokens !== undefined) outcome.completionTokens = tokens;
      }
      const choice = asRecord(Array.isArray(chunk.choices) ? chunk.choices[0] : undefined);
      if (!choice) return;
      if (typeof choice.finish_reason === "string") outcome.finishReason = choice.finish_reason;
      const delta = asRecord(choice.delta);
      if (!delta) return;
      const reasoning = [delta.reasoning_content, delta.reasoning, delta.reasoning_text].find(
        (v) => typeof v === "string" && v !== "",
      );
      const content = typeof delta.content === "string" ? delta.content : "";
      const tools = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      if (reasoning !== undefined || content !== "" || tools.length > 0) {
        outcome.deltaCount++;
        outcome.firstDeltaMs ??= Date.now() - started;
      }
      if (typeof reasoning === "string") outcome.reasoning += reasoning;
      outcome.content += content;
      for (const raw of tools) {
        const call = asRecord(raw);
        if (!call) continue;
        const index = typeof call.index === "number" ? call.index : 0;
        const entry = calls.get(index) ?? { name: "", arguments: "" };
        const fn = asRecord(call.function);
        if (typeof fn?.name === "string") entry.name += fn.name;
        if (typeof fn?.arguments === "string") entry.arguments += fn.arguments;
        calls.set(index, entry);
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("data:")) handle(line.slice(5).trim());
        newline = buffer.indexOf("\n");
      }
    }
    if (buffer.startsWith("data:")) handle(buffer.slice(5).trim());
    outcome.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
    outcome.endMs = Date.now() - started;
    return outcome;
  } catch (error) {
    outcome.errorText ??= error instanceof Error ? error.message : String(error);
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

type Rejection =
  | Extract<
      CompatSuggestion["reason"],
      "developer-role-rejected" | "max-completion-tokens-rejected" | "reasoning-effort-rejected"
    >
  | "store-rejected"
  | "stream-options-rejected";

/** Which parameter a 400/422 complains about. */
function rejectedParameter(
  status: number | null,
  text: string | undefined,
  body: Record<string, unknown>,
): Rejection | undefined {
  if (status !== 400 && status !== 422) return undefined;
  const message = (text ?? "").toLowerCase();
  if ("max_completion_tokens" in body && message.includes("max_completion_tokens"))
    return "max-completion-tokens-rejected";
  if ("reasoning_effort" in body && message.includes("reasoning_effort")) return "reasoning-effort-rejected";
  if (message.includes("developer")) return "developer-role-rejected";
  if ("stream_options" in body && message.includes("stream_options")) return "stream-options-rejected";
  if ("store" in body && /\bstore\b/.test(message)) return "store-rejected";
  return undefined;
}

interface RequestShape {
  compat: EffectiveCompat;
  includeReasoningEffort: boolean;
}

function buildBody(
  target: DeepCheckTarget,
  shape: RequestShape,
  messages: { role: string; content: string }[],
  maxTokens: number,
  thinking: boolean,
  tools?: unknown[],
): Record<string, unknown> {
  const { compat } = shape;
  const instructionRole = target.reasoning && compat.supportsDeveloperRole ? "developer" : "system";
  const body: Record<string, unknown> = {
    model: target.modelId,
    messages: messages.map((m) => (m.role === "system" ? { ...m, role: instructionRole } : m)),
    stream: true,
  };
  if (compat.supportsUsageInStreaming) body.stream_options = { include_usage: true };
  if (compat.supportsStore) body.store = false;
  body[compat.maxTokensField] = maxTokens;
  if (tools) body.tools = tools;
  if (target.reasoning) {
    if (compat.thinkingFormat === "qwen-chat-template") {
      body.chat_template_kwargs = { enable_thinking: thinking };
    } else if (shape.includeReasoningEffort && compat.supportsReasoningEffort) {
      const map = target.thinkingLevelMap ?? {};
      const effort = thinking
        ? (["low", "medium", "minimal", "high"] as const)
            .map((l) => (l in map ? map[l] : l))
            .find((v) => typeof v === "string")
        : map.off;
      if (typeof effort === "string") body.reasoning_effort = effort;
    }
  }
  return body;
}

const PING_MESSAGES = [
  { role: "system", content: "You are a connectivity check. Answer in one word." },
  { role: "user", content: "Reply with the single word: ready" },
];

const TOOL_MESSAGES = [
  { role: "system", content: "You can call tools. Call a tool when asked to." },
  { role: "user", content: "Call the get_weather tool for the city Tokyo. Do not answer in text." },
];

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    },
  },
};

export interface DeepCheckOptions {
  fetch?: FetchLike;
  /** Per request. */
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Two small requests to the model (manual only). Findings become suggestions; nothing is applied.
 */
export async function deepCheck(target: DeepCheckTarget, options: DeepCheckOptions = {}): Promise<ModelDeepCheck> {
  const fetchImpl: FetchLike = options.fetch ?? ((u, init) => fetch(u, init));
  const timeoutMs = options.timeoutMs ?? DEEP_CHECK_TIMEOUT_MS;
  const checkedAt = (options.now ?? Date.now)();
  const url = `${target.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const configured = effectiveCompat(target.compat);
  const shape: RequestShape = { compat: { ...configured }, includeReasoningEffort: true };
  const suggestions: CompatSuggestion[] = [];
  const suggest = (field: CompatSuggestion["field"], value: unknown, reason: CompatSuggestion["reason"]) => {
    if (!suggestions.some((s) => s.field === field)) suggestions.push({ field, value, reason });
  };

  /** Sends one request; on a recognised rejection adjusts the request shape and retries (at most 4 times). */
  const send = async (build: () => Record<string, unknown>): Promise<StreamOutcome> => {
    let outcome: StreamOutcome = {
      status: null,
      content: "",
      reasoning: "",
      toolCalls: [],
      usageSeen: false,
      deltaCount: 0,
    };
    for (let attempt = 0; attempt < 5; attempt++) {
      const body = build();
      outcome = await streamChat(url, body, target.apiKey, fetchImpl, timeoutMs);
      const rejected = rejectedParameter(outcome.status, outcome.errorText, body);
      if (!rejected) return outcome;
      switch (rejected) {
        case "max-completion-tokens-rejected":
          shape.compat.maxTokensField = "max_tokens";
          suggest("maxTokensField", "max_tokens", rejected);
          break;
        case "reasoning-effort-rejected":
          shape.includeReasoningEffort = false;
          suggest("supportsReasoningEffort", false, rejected);
          break;
        case "developer-role-rejected":
          if (!shape.compat.supportsDeveloperRole) return outcome;
          shape.compat.supportsDeveloperRole = false;
          suggest("supportsDeveloperRole", false, rejected);
          break;
        case "stream-options-rejected":
          shape.compat.supportsUsageInStreaming = false;
          suggest("supportsUsageInStreaming", false, "no-usage-in-stream");
          break;
        case "store-rejected":
          // No reason code exists for this one in the contract; retry silently so the rest can be checked.
          shape.compat.supportsStore = false;
          break;
      }
    }
    return outcome;
  };

  const ping = await send(() => buildBody(target, shape, PING_MESSAGES, 32, true));
  const result: ModelDeepCheck = { checkedAt, ok: false, suggestions };
  if (ping.status !== 200) {
    result.error =
      ping.status === null
        ? (ping.errorText ?? "no response")
        : `HTTP ${ping.status}: ${(ping.errorText ?? "").slice(0, 300)}`;
    return result;
  }
  if (ping.firstDeltaMs !== undefined) result.ttftMs = ping.firstDeltaMs;
  result.usageReported = ping.usageSeen && ping.completionTokens !== undefined;
  if (ping.finishReason !== undefined) result.finishReason = ping.finishReason;
  const tokens = ping.completionTokens ?? ping.deltaCount;
  if (ping.firstDeltaMs !== undefined && ping.endMs !== undefined && ping.endMs > ping.firstDeltaMs && tokens > 1) {
    result.tokensPerSecond = Math.round(((tokens - 1) / ((ping.endMs - ping.firstDeltaMs) / 1000)) * 10) / 10;
  }
  if (target.reasoning) {
    if (ping.reasoning !== "") result.reasoningSeparated = true;
    else if (/<think>|<\/think>/i.test(ping.content)) result.reasoningSeparated = false;
  }
  if (shape.compat.supportsUsageInStreaming && !result.usageReported)
    suggest("supportsUsageInStreaming", false, "no-usage-in-stream");
  if (configured.supportsFinishReason && ping.finishReason === undefined)
    suggest("supportsFinishReason", false, "no-finish-reason");

  const tool = await send(() => buildBody(target, shape, TOOL_MESSAGES, 256, false, [WEATHER_TOOL]));
  if (tool.status === 200) {
    const call = tool.toolCalls.find((c) => c.name === "get_weather");
    let argsOk = false;
    if (call) {
      try {
        argsOk = typeof JSON.parse(call.arguments || "{}") === "object";
      } catch {
        argsOk = false;
      }
    }
    result.toolCallOk = argsOk;
  } else {
    result.toolCallOk = false;
    result.error =
      tool.status === null
        ? (tool.errorText ?? "no response")
        : `HTTP ${tool.status}: ${(tool.errorText ?? "").slice(0, 300)}`;
  }
  result.ok = ping.status === 200 && result.toolCallOk === true;
  return result;
}
