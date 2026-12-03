// HTTP probes of local model servers (docs/design/services.md §3.1). Returns the raw `ServerProbe` shapes
// that `classifyServer` (src/shared/models.ts) decides on; nothing here looks at port numbers.
//
// Public API
//   httpJson(url, options)                 one request with a timeout and a body size limit → HttpProbe
//   probeStage1(origin, options)           GET /v1/models
//   probeStage2(probe, options)            /props, /api/version, /api/v1/models, /version (+ Ollama details)
//   probeServer(origin, options)           both stages for one origin
//   probeEndpoints(targets, options)       many origins: 8 in parallel, 1.5 s per request, 3 s per stage
//
// Keys: `apiKeyFor(origin)` supplies a Bearer token for endpoints that answered 401/403. Keys are sent only to
// the origin they belong to, redirects are never followed, and nothing here logs.
// No `vscode` import.

import type {
  HttpProbe,
  LlamaCppProps,
  LmStudioModelsResponse,
  OllamaPsResponse,
  OllamaShowResponse,
  OllamaTagsResponse,
  OllamaVersionResponse,
  OpenAiModelsResponse,
  ServerClassification,
  ServerProbe,
  VllmVersionResponse,
} from "@shared/models";
import { classifyServer } from "@shared/models";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const PROBE_REQUEST_TIMEOUT_MS = 1_500;
export const PROBE_STAGE_TIMEOUT_MS = 3_000;
export const PROBE_CONCURRENCY = 8;
/** `/props` carries the whole chat template; Ollama tag lists can be long. */
export const PROBE_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_OLLAMA_SHOW = 16;
const MAX_ROUTER_PROPS = 16;

export interface HttpJsonOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  apiKey?: string;
  signal?: AbortSignal;
  method?: "GET" | "POST";
  body?: unknown;
}

function isRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    const code = (current as { code?: unknown }).code;
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "ENOTFOUND")
      return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Reads at most `maxBytes` of a body; undefined when it is larger. */
async function readLimited(response: Response, maxBytes: number): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** One request. Never throws: connection problems come back as `status: null` with a `failure`. */
export async function httpJson<T>(url: string, options: HttpJsonOptions = {}): Promise<HttpProbe<T>> {
  const doFetch: FetchLike = options.fetch ?? ((u, init) => fetch(u, init));
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? PROBE_REQUEST_TIMEOUT_MS);
  const onAbort = () => {
    timedOut = true;
    controller.abort();
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    const response = await doFetch(url, init);
    const text = await readLimited(response, options.maxBytes ?? PROBE_MAX_BODY_BYTES);
    if (text === undefined) return { status: response.status, failure: "error" };
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    return body === undefined ? { status: response.status } : { status: response.status, body: body as T };
  } catch (error) {
    if (timedOut) return { status: null, failure: "timeout" };
    return { status: null, failure: isRefused(error) ? "refused" : "error" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface ProbeOptions {
  fetch?: FetchLike;
  requestTimeoutMs?: number;
  maxBodyBytes?: number;
  apiKey?: string;
  signal?: AbortSignal;
}

function getter(origin: string, options: ProbeOptions) {
  const base = origin.replace(/\/+$/, "");
  return <T>(path: string, init: Pick<HttpJsonOptions, "method" | "body"> = {}) =>
    httpJson<T>(`${base}${path}`, {
      ...init,
      timeoutMs: options.requestTimeoutMs ?? PROBE_REQUEST_TIMEOUT_MS,
      maxBytes: options.maxBodyBytes ?? PROBE_MAX_BODY_BYTES,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
}

/** Stage 1: `GET {origin}/v1/models`. */
export async function probeStage1(origin: string, options: ProbeOptions = {}): Promise<ServerProbe> {
  const v1Models = await getter(origin, options)<OpenAiModelsResponse>("/v1/models");
  return { origin, v1Models };
}

/** Stage 1 answered with an OpenAI-style model list. */
export function isModelList(probe: ServerProbe): boolean {
  const body = probe.v1Models.body;
  return (
    probe.v1Models.status === 200 &&
    typeof body === "object" &&
    body !== null &&
    Array.isArray(body.data) &&
    body.data.every((entry) => typeof entry === "object" && entry !== null && typeof entry.id === "string")
  );
}

/** Stage 2: the endpoints that tell llama.cpp, Ollama, LM Studio and vLLM apart. Mutates and returns `probe`. */
export async function probeStage2(probe: ServerProbe, options: ProbeOptions = {}): Promise<ServerProbe> {
  if (!isModelList(probe)) return probe;
  const get = getter(probe.origin, options);
  const [llamaProps, ollamaVersion, lmStudioModels, vllmVersion] = await Promise.all([
    get<LlamaCppProps>("/props"),
    get<OllamaVersionResponse>("/api/version"),
    get<LmStudioModelsResponse>("/api/v1/models"),
    get<VllmVersionResponse>("/version"),
  ]);
  probe.llamaProps = llamaProps;
  probe.ollamaVersion = ollamaVersion;
  probe.lmStudioModels = lmStudioModels;
  probe.vllmVersion = vllmVersion;

  // llama.cpp router mode: the bare /props describes the router; each loaded model has its own (as Pi's llama.cpp
  // provider reads them). Unloaded models are not started just to be described.
  const routed = (probe.v1Models.body?.data ?? []).filter((entry) => entry.status?.value === "loaded");
  if (routed.length > 0) {
    const answers = await Promise.all(
      routed
        .slice(0, MAX_ROUTER_PROPS)
        .map(
          async (entry) =>
            [entry.id, await get<LlamaCppProps>(`/props?model=${encodeURIComponent(entry.id)}`)] as const,
        ),
    );
    probe.llamaModelProps = Object.fromEntries(answers);
  }

  if (ollamaVersion.status === 200 && typeof ollamaVersion.body?.version === "string") {
    const [tags, ps] = await Promise.all([get<OllamaTagsResponse>("/api/tags"), get<OllamaPsResponse>("/api/ps")]);
    probe.ollamaTags = tags;
    probe.ollamaPs = ps;
    const fromTags = Array.isArray(tags.body?.models) ? tags.body.models.map((m) => m?.name) : [];
    const fromList = probe.v1Models.body?.data?.map((m) => m.id) ?? [];
    const names = [
      ...new Set([...fromTags, ...fromList].filter((n): n is string => typeof n === "string" && n !== "")),
    ];
    const shows = await Promise.all(
      names.slice(0, MAX_OLLAMA_SHOW).map(async (name) => {
        const show = await get<OllamaShowResponse>("/api/show", { method: "POST", body: { model: name } });
        return [name, show] as const;
      }),
    );
    probe.ollamaShow = Object.fromEntries(shows);
  }
  return probe;
}

export async function probeServer(origin: string, options: ProbeOptions = {}): Promise<ServerProbe> {
  return probeStage2(await probeStage1(origin, options), options);
}

// ---------------------------------------------------------------------------------------------------------
// Many endpoints
// ---------------------------------------------------------------------------------------------------------

export interface ProbeTarget {
  /** `http://host:port`. */
  origin: string;
  source: "default-port" | "models-json" | "environment" | "user";
}

export interface ProbeOutcome {
  target: ProbeTarget;
  probe: ServerProbe;
  classification: ServerClassification;
  probedAt: number;
}

export interface ProbeEndpointsOptions extends Omit<ProbeOptions, "apiKey"> {
  /** Bearer key for an origin (from SecretStorage). */
  apiKeyFor?: (origin: string) => string | undefined;
  concurrency?: number;
  /** Deadline for each stage across all endpoints. */
  stageTimeoutMs?: number;
  now?: () => number;
}

async function pool<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await run(item);
    }
  });
  await Promise.all(workers);
}

function stageSignal(timeoutMs: number, outer: AbortSignal | undefined): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  outer?.addEventListener("abort", onAbort, { once: true });
  if (outer?.aborted) controller.abort();
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    },
  };
}

/** Probes every target (stage 1 for all, stage 2 for the model servers) and classifies the answers. */
export async function probeEndpoints(
  targets: readonly ProbeTarget[],
  options: ProbeEndpointsOptions = {},
): Promise<ProbeOutcome[]> {
  const now = options.now ?? Date.now;
  const stageTimeout = options.stageTimeoutMs ?? PROBE_STAGE_TIMEOUT_MS;
  const concurrency = options.concurrency ?? PROBE_CONCURRENCY;
  const base: ProbeOptions = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
  };
  const withKey = (origin: string, signal: AbortSignal): ProbeOptions => {
    const apiKey = options.apiKeyFor?.(origin);
    return apiKey ? { ...base, apiKey, signal } : { ...base, signal };
  };

  const probes = new Map<string, ServerProbe>();
  const stage1 = stageSignal(stageTimeout, options.signal);
  try {
    await pool(targets, concurrency, async (target) => {
      probes.set(target.origin, await probeStage1(target.origin, withKey(target.origin, stage1.signal)));
    });
  } finally {
    stage1.done();
  }

  const servers = targets.filter((target) => {
    const probe = probes.get(target.origin);
    return probe !== undefined && isModelList(probe);
  });
  const stage2 = stageSignal(stageTimeout, options.signal);
  try {
    await pool(servers, concurrency, async (target) => {
      await probeStage2(probes.get(target.origin) as ServerProbe, withKey(target.origin, stage2.signal));
    });
  } finally {
    stage2.done();
  }

  const probedAt = now();
  return targets.map((target) => {
    const probe = probes.get(target.origin) ?? {
      origin: target.origin,
      v1Models: { status: null, failure: "timeout" },
    };
    return { target, probe, classification: classifyServer(probe), probedAt };
  });
}
