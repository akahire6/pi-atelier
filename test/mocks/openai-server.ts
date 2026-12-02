// A scripted OpenAI-compatible HTTP server for tests. It stands in for the local LLM so that the real Pi
// binary can be driven end to end without a model. See test/mocks/README.md.
//
// What it does:
//   * POST /v1/chat/completions — plays the next scripted "turn" as an SSE stream in the chunk format that
//     Pi's `openai-completions` client consumes (content / reasoning_content / tool_calls deltas,
//     finish_reason, trailing usage chunk, `[DONE]`).
//   * Records every chat request body, so tests can assert exactly what the model was sent.
//   * Serves the auxiliary endpoints that server detection probes (llama.cpp, Ollama, LM Studio, vLLM,
//     a generic OpenAI-compatible server, and "some unrelated JSON API").
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";

// ---------------------------------------------------------------------------------------------------
// Script DSL
// ---------------------------------------------------------------------------------------------------

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | (string & {});

export interface UsageInput {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export type Step =
  | { kind: "text"; text: string; chunkSize?: number; delayMs?: number }
  | { kind: "thinking"; text: string; chunkSize?: number; delayMs?: number; field: ReasoningField }
  | { kind: "toolCall"; name: string; args: unknown; id?: string; fragmentSize?: number; rawArguments?: string }
  | { kind: "finish"; reason: FinishReason }
  | { kind: "noFinish" }
  | { kind: "usage"; usage: UsageInput }
  | { kind: "httpError"; status: number; body?: unknown; headers?: Record<string, string> }
  | { kind: "disconnect" }
  | { kind: "hang" }
  | { kind: "delay"; ms: number }
  | { kind: "raw"; data: string };

export type ReasoningField = "reasoning_content" | "reasoning" | "reasoning_text";

/** Stream assistant text. `chunkSize` is in code points (default 16). */
export function text(value: string, options: { chunkSize?: number; delayMs?: number } = {}): Step {
  return { kind: "text", text: value, ...options };
}

/** Stream reasoning the way llama.cpp does (`reasoning_content`), or through another field. */
export function thinking(
  value: string,
  options: { chunkSize?: number; delayMs?: number; field?: ReasoningField } = {},
): Step {
  const { field, ...rest } = options;
  return { kind: "thinking", text: value, ...rest, field: field ?? "reasoning_content" };
}

/**
 * Stream one tool call. Several `toolCall` steps in one turn become parallel calls (index 0, 1, …).
 * `fragmentSize` splits the JSON arguments into several deltas; `rawArguments` sends an exact
 * (possibly malformed) arguments string instead of `JSON.stringify(args)`.
 */
export function toolCall(
  name: string,
  args: unknown = {},
  options: { id?: string; fragmentSize?: number; rawArguments?: string } = {},
): Step {
  return { kind: "toolCall", name, args, ...options };
}

/** Explicit finish_reason. Without it a turn ends with "tool_calls" if it made tool calls, else "stop". */
export function finish(reason: FinishReason = "stop"): Step {
  return { kind: "finish", reason };
}

/** End the stream with `[DONE]` but never send a finish_reason (Pi reports "Stream ended without finish_reason"). */
export function noFinish(): Step {
  return { kind: "noFinish" };
}

/** Token usage for the trailing usage chunk. Without it, usage is estimated from the sizes involved. */
export function usage(value: UsageInput): Step {
  return { kind: "usage", usage: value };
}

/** Respond with an HTTP error instead of a stream. Must be the first step of the turn. */
export function httpError(status: number, body?: unknown, headers?: Record<string, string>): Step {
  return { kind: "httpError", status, body, headers };
}

/** Destroy the connection at this point (mid-stream network failure). */
export function disconnect(): Step {
  return { kind: "disconnect" };
}

/** Stop sending and keep the connection open until the client aborts or the server closes. */
export function hang(): Step {
  return { kind: "hang" };
}

export function delay(ms: number): Step {
  return { kind: "delay", ms };
}

/** Write one raw SSE `data:` payload verbatim (for malformed-chunk tests). */
export function raw(data: string): Step {
  return { kind: "raw", data };
}

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
  tool_call_id?: string;
  name?: string;
  [key: string]: unknown;
}

export interface ToolDeclaration {
  type?: string;
  function?: { name?: string; description?: string; parameters?: unknown; strict?: boolean };
  [key: string]: unknown;
}

/** One recorded POST /v1/chat/completions request. */
export interface RecordedRequest {
  /** 1-based position among chat completion requests. */
  index: number;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** Parsed JSON body exactly as Pi sent it. */
  body: Record<string, unknown>;
  rawBody: string;
  messages: ChatMessage[];
  tools: ToolDeclaration[] | undefined;
  /** False when no scripted turn was left and the fallback answered. */
  scripted: boolean;
  /** True once the client closed the connection before the turn finished playing. */
  aborted: boolean;
  /** Resolves when the server has finished (or abandoned) the response. */
  done: Promise<void>;
}

export type Responder = (request: RecordedRequest) => Step[] | Promise<Step[]>;
/** A turn is the model's whole answer to one request: a list of steps, or a function that computes it. */
export type Turn = Step[] | Responder;

// ---------------------------------------------------------------------------------------------------
// Request inspection helpers
// ---------------------------------------------------------------------------------------------------

/** Flattens OpenAI message content (string or content-part array) to plain text. */
export function messageText(message: ChatMessage | undefined): string {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
}

export function messagesByRole(request: RecordedRequest, role: string): ChatMessage[] {
  return request.messages.filter((message) => message.role === role);
}

export function lastUserText(request: RecordedRequest): string {
  return messageText(messagesByRole(request, "user").at(-1));
}

/** Tool result messages (`role: "tool"`) in a request, in order. */
export function toolResults(request: RecordedRequest): Array<{ toolCallId: string | undefined; text: string }> {
  return messagesByRole(request, "tool").map((message) => ({
    toolCallId: message.tool_call_id,
    text: messageText(message),
  }));
}

export function toolNames(request: RecordedRequest): string[] {
  return (request.tools ?? []).map((tool) => tool.function?.name ?? "").filter((name) => name.length > 0);
}

// ---------------------------------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------------------------------

export type Personality = "llamacpp" | "llamacpp-router" | "ollama" | "lmstudio" | "vllm" | "generic" | "not-llm";

export interface MockOpenAIServerOptions {
  /** Which server the auxiliary endpoints imitate. Default "llamacpp". */
  personality?: Personality;
  /** Model id reported by listing endpoints. Default "mock-model". */
  modelId?: string;
  /** Runtime context length reported by the server. Default 32768. */
  nCtx?: number;
  /** Training context length (deliberately different from nCtx). Default 131072. */
  nCtxTrain?: number;
  /** When set, every route requires `Authorization: Bearer <apiKey>` and answers 401 otherwise. */
  apiKey?: string;
  /** Delay between stream chunks when a step does not set its own. Default 0. */
  chunkDelayMs?: number;
  /** What the listed model claims to support (llama.cpp `chat_template_caps`, Ollama `capabilities`, …). */
  caps?: Partial<ModelCaps>;
}

export interface ModelCaps {
  tools: boolean;
  vision: boolean;
  reasoning: boolean;
  reasoningEffortLevels: string[];
  /** llama.cpp `default_generation_settings.params.reasoning_format`. */
  reasoningFormat: string;
  /** Raw chat template text (llama.cpp `/props.chat_template`). */
  chatTemplate: string;
}

export interface AuxRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface AuxResponse {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
}

export type RouteHandler = (request: AuxRequest) => AuxResponse | Promise<AuxResponse>;

export interface RunningMockServer {
  /** Origin, e.g. `http://127.0.0.1:53211`. */
  url: string;
  /** OpenAI base URL, e.g. `http://127.0.0.1:53211/v1`. */
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

const DEFAULT_CAPS: ModelCaps = {
  tools: true,
  vision: false,
  reasoning: true,
  reasoningEffortLevels: ["none", "minimal", "low", "medium", "high"],
  reasoningFormat: "auto",
  chatTemplate: "{{ bos_token }}{% for message in messages %}{{ message.content }}{% endfor %}",
};

const CREATED = 1_700_000_000;

export class MockOpenAIServer {
  /** Chat completion requests, in arrival order. */
  readonly requests: RecordedRequest[] = [];
  /** Every non-chat request (detection probes and the like), in arrival order. */
  readonly auxRequests: AuxRequest[] = [];

  personality: Personality;
  modelId: string;
  nCtx: number;
  nCtxTrain: number;
  apiKey: string | undefined;
  chunkDelayMs: number;
  caps: ModelCaps;

  private readonly queue: Turn[] = [];
  private fallback: Turn | undefined;
  private readonly routes = new Map<string, RouteHandler>();
  private readonly sockets = new Set<Socket>();
  private readonly waiters: Array<{ count: number; resolve: (request: RecordedRequest) => void }> = [];
  private readonly closeListeners = new Set<() => void>();
  private server: http.Server | undefined;
  private running: RunningMockServer | undefined;

  constructor(options: MockOpenAIServerOptions = {}) {
    this.personality = options.personality ?? "llamacpp";
    this.modelId = options.modelId ?? "mock-model";
    this.nCtx = options.nCtx ?? 32_768;
    this.nCtxTrain = options.nCtxTrain ?? 131_072;
    this.apiKey = options.apiKey;
    this.chunkDelayMs = options.chunkDelayMs ?? 0;
    this.caps = { ...DEFAULT_CAPS, ...options.caps };
  }

  // -- scripting ------------------------------------------------------------------------------------

  /** Queue turns. Each chat request consumes the next one. */
  enqueue(...turns: Turn[]): this {
    this.queue.push(...turns);
    return this;
  }

  /**
   * What to answer when the queue is empty. By default the server answers HTTP 400 with a clear message
   * (400 is not retried by Pi, so a missing turn fails the test quickly instead of timing out).
   */
  setFallback(turn: Turn | undefined): this {
    this.fallback = turn;
    return this;
  }

  /** Number of queued turns not yet consumed. */
  get pendingTurns(): number {
    return this.queue.length;
  }

  /** Drop queued turns and recorded requests (the server keeps running). */
  reset(): void {
    this.queue.length = 0;
    this.requests.length = 0;
    this.auxRequests.length = 0;
    this.fallback = undefined;
  }

  /** Add or replace an auxiliary route, e.g. `server.route("GET", "/props", () => ({ json: {...} }))`. */
  route(method: string, path: string, handler: RouteHandler): this {
    this.routes.set(`${method.toUpperCase()} ${path}`, handler);
    return this;
  }

  // -- inspection -----------------------------------------------------------------------------------

  lastRequest(): RecordedRequest {
    const request = this.requests.at(-1);
    if (!request) throw new Error("mock-openai: no chat completion request has been received");
    return request;
  }

  /** Resolves with the n-th (1-based) chat request once it has arrived. */
  waitForRequest(count: number, timeoutMs = 5_000): Promise<RecordedRequest> {
    const existing = this.requests[count - 1];
    if (existing) return Promise.resolve(existing);
    return new Promise<RecordedRequest>((resolve, reject) => {
      const waiter = {
        count,
        resolve: (request: RecordedRequest) => {
          clearTimeout(timer);
          resolve(request);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(
          new Error(
            `mock-openai: request #${count} did not arrive within ${timeoutMs} ms (have ${this.requests.length})`,
          ),
        );
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  // -- lifecycle ------------------------------------------------------------------------------------

  get url(): string {
    return this.requireRunning().url;
  }

  get baseUrl(): string {
    return this.requireRunning().baseUrl;
  }

  async start(): Promise<RunningMockServer> {
    if (this.running) return this.running;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `mock-openai internal error: ${String(error)}` } }));
      });
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    this.server = server;
    this.running = {
      url: `http://127.0.0.1:${port}`,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      port,
      close: () => this.close(),
    };
    return this.running;
  }

  /** Ends open streams (including `hang()`), destroys sockets and stops listening. */
  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    this.running = undefined;
    for (const listener of [...this.closeListeners]) listener();
    for (const socket of [...this.sockets]) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private requireRunning(): RunningMockServer {
    if (!this.running) throw new Error("mock-openai: server is not started");
    return this.running;
  }

  // -- request handling -----------------------------------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const rawBody = await readBody(req);

    if (this.apiKey !== undefined && req.headers.authorization !== `Bearer ${this.apiKey}`) {
      this.auxRequests.push({ method, path, headers: req.headers, body: rawBody });
      sendJson(res, 401, {
        error: { message: "Invalid API key", type: "invalid_request_error", code: "invalid_api_key" },
      });
      return;
    }

    const isChat = method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions");
    if (isChat && this.personality !== "not-llm") {
      await this.handleChat(req, res, path, rawBody);
      return;
    }

    const aux: AuxRequest = { method, path, headers: req.headers, body: rawBody };
    this.auxRequests.push(aux);
    const handler = this.routes.get(`${method} ${path}`) ?? this.builtinRoute(method, path);
    if (!handler) {
      // FastAPI-style 404 for the unrelated API, OpenAI-style elsewhere.
      if (this.personality === "not-llm") sendJson(res, 404, { detail: "Not Found" });
      else sendJson(res, 404, { error: { message: `Unknown route: ${method} ${path}`, type: "not_found" } });
      return;
    }
    const response = await handler(aux);
    const headers = { ...(response.headers ?? {}) };
    if (response.json !== undefined) {
      sendJson(res, response.status ?? 200, response.json, headers);
    } else {
      res.writeHead(response.status ?? 200, { "Content-Type": "text/plain; charset=utf-8", ...headers });
      res.end(response.text ?? "");
    }
  }

  private async handleChat(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
    rawBody: string,
  ): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("body is not an object");
      body = parsed as Record<string, unknown>;
    } catch (error) {
      sendJson(res, 400, { error: { message: `mock-openai: invalid JSON body (${String(error)})` } });
      return;
    }

    let markDone: () => void = () => {};
    const turn = this.queue.shift() ?? this.fallback;
    const record: RecordedRequest = {
      index: this.requests.length + 1,
      path,
      headers: req.headers,
      body,
      rawBody,
      messages: Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [],
      tools: Array.isArray(body.tools) ? (body.tools as ToolDeclaration[]) : undefined,
      scripted: turn !== undefined,
      aborted: false,
      done: new Promise<void>((resolve) => {
        markDone = resolve;
      }),
    };
    this.requests.push(record);
    for (const waiter of [...this.waiters]) {
      if (this.requests.length >= waiter.count) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        const target = this.requests[waiter.count - 1];
        if (target) waiter.resolve(target);
      }
    }

    try {
      if (!turn) {
        sendJson(res, 400, {
          error: {
            message: `mock-openai: no scripted turn left for chat request #${record.index}. Enqueue a turn or set a fallback.`,
            type: "invalid_request_error",
          },
        });
        return;
      }
      const steps = typeof turn === "function" ? await turn(record) : turn;
      await this.play(res, record, steps);
    } finally {
      markDone();
    }
  }

  private async play(res: http.ServerResponse, record: RecordedRequest, steps: Step[]): Promise<void> {
    const streaming = record.body.stream === true;
    const model = typeof record.body.model === "string" ? record.body.model : this.modelId;
    const includeUsage =
      typeof record.body.stream_options === "object" &&
      record.body.stream_options !== null &&
      (record.body.stream_options as { include_usage?: unknown }).include_usage === true;
    const id = `chatcmpl-mock-${record.index}`;

    let clientGone = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientGone = true;
        record.aborted = true;
      }
    });

    // Aggregates, used for the non-streaming response and for the usage estimate.
    let content = "";
    let reasoning = "";
    let reasoningField: ReasoningField = "reasoning_content";
    const calls: Array<{ id: string; name: string; arguments: string }> = [];
    let finishReason: FinishReason | undefined;
    let suppressFinish = false;
    let explicitUsage: UsageInput | undefined;
    let started = false;
    /** Resolves once the most recent chunk has been handed to the socket. */
    let flushed: Promise<void> = Promise.resolve();

    const send = (payload: unknown) => {
      if (!streaming || clientGone) return;
      if (!started) {
        started = true;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
      }
      flushed = new Promise<void>((resolve) => {
        res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`, () => resolve());
      });
    };
    const chunk = (delta: Record<string, unknown>, reason: FinishReason | null = null) => ({
      id,
      object: "chat.completion.chunk",
      created: CREATED,
      model,
      choices: [{ index: 0, delta, finish_reason: reason }],
    });
    let roleSent = false;
    const ensureRole = () => {
      if (roleSent) return;
      roleSent = true;
      send(chunk({ role: "assistant", content: null }));
    };
    const pause = async (ms: number | undefined) => {
      const wait = ms ?? this.chunkDelayMs;
      if (wait > 0) await sleep(wait);
    };

    for (const step of steps) {
      if (clientGone) return;
      switch (step.kind) {
        case "httpError": {
          if (started) {
            res.destroy();
            return;
          }
          const body = step.body ?? {
            error: { message: `mock-openai: scripted HTTP ${step.status}`, type: "server_error", code: step.status },
          };
          sendJson(res, step.status, body, step.headers);
          return;
        }
        case "delay":
          await sleep(step.ms);
          break;
        case "text":
          ensureRole();
          for (const piece of splitCodePoints(step.text, step.chunkSize ?? 16)) {
            if (clientGone) return;
            content += piece;
            send(chunk({ content: piece }));
            await pause(step.delayMs);
          }
          break;
        case "thinking":
          ensureRole();
          reasoningField = step.field;
          for (const piece of splitCodePoints(step.text, step.chunkSize ?? 16)) {
            if (clientGone) return;
            reasoning += piece;
            send(chunk({ [step.field]: piece }));
            await pause(step.delayMs);
          }
          break;
        case "toolCall": {
          ensureRole();
          const index = calls.length;
          const callId = step.id ?? `call_mock_${record.index}_${index}`;
          const argumentsText = step.rawArguments ?? JSON.stringify(step.args ?? {});
          calls.push({ id: callId, name: step.name, arguments: argumentsText });
          send(
            chunk({
              tool_calls: [{ index, id: callId, type: "function", function: { name: step.name, arguments: "" } }],
            }),
          );
          const size = step.fragmentSize ?? Math.max(1, argumentsText.length);
          for (const piece of splitCodePoints(argumentsText, size)) {
            if (clientGone) return;
            send(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }));
            await pause(undefined);
          }
          break;
        }
        case "finish":
          ensureRole();
          finishReason = step.reason;
          send(chunk({}, step.reason));
          break;
        case "noFinish":
          suppressFinish = true;
          break;
        case "usage":
          explicitUsage = step.usage;
          break;
        case "raw":
          send(step.data);
          break;
        case "disconnect":
          if (!started && streaming) {
            // Make sure the client sees a started response that then dies, not a refused connection.
            ensureRole();
          }
          // Let what was already written reach the client, then cut the connection.
          await flushed;
          res.destroy();
          return;
        case "hang":
          if (streaming) ensureRole();
          await this.untilClosed(res);
          return;
      }
    }
    if (clientGone) return;

    if (finishReason === undefined && !suppressFinish) {
      ensureRole();
      finishReason = calls.length > 0 ? "tool_calls" : "stop";
      send(chunk({}, finishReason));
    }

    const promptTokens = Math.ceil(JSON.stringify(record.messages).length / 4);
    const completionTokens = Math.ceil(
      (content.length + reasoning.length + calls.reduce((n, c) => n + c.arguments.length, 0)) / 4,
    );
    const usageBody = {
      prompt_tokens: explicitUsage?.prompt_tokens ?? promptTokens,
      completion_tokens: explicitUsage?.completion_tokens ?? completionTokens,
      total_tokens:
        explicitUsage?.total_tokens ??
        (explicitUsage?.prompt_tokens ?? promptTokens) + (explicitUsage?.completion_tokens ?? completionTokens),
      ...(explicitUsage?.prompt_tokens_details ? { prompt_tokens_details: explicitUsage.prompt_tokens_details } : {}),
      ...(explicitUsage?.completion_tokens_details
        ? { completion_tokens_details: explicitUsage.completion_tokens_details }
        : {}),
    };

    if (streaming) {
      ensureRole();
      if (includeUsage || explicitUsage) {
        send({ id, object: "chat.completion.chunk", created: CREATED, model, choices: [], usage: usageBody });
      }
      send("[DONE]");
      res.end();
      return;
    }

    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created: CREATED,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: content.length > 0 ? content : null,
            ...(reasoning.length > 0 ? { [reasoningField]: reasoning } : {}),
            ...(calls.length > 0
              ? {
                  tool_calls: calls.map((c) => ({
                    id: c.id,
                    type: "function",
                    function: { name: c.name, arguments: c.arguments },
                  })),
                }
              : {}),
          },
          finish_reason: finishReason ?? null,
        },
      ],
      usage: usageBody,
    });
  }

  private untilClosed(res: http.ServerResponse): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        this.closeListeners.delete(finish);
        resolve();
      };
      this.closeListeners.add(finish);
      res.on("close", finish);
    });
  }

  // -- auxiliary endpoints --------------------------------------------------------------------------

  private builtinRoute(method: string, path: string): RouteHandler | undefined {
    const key = `${method} ${path}`;
    const openAiModels = (extra: Record<string, unknown> = {}, ownedBy = "mock") => ({
      json: {
        object: "list",
        data: [{ id: this.modelId, object: "model", created: CREATED, owned_by: ownedBy, ...extra }],
      },
    });

    switch (this.personality) {
      case "llamacpp":
      case "llamacpp-router": {
        const router = this.personality === "llamacpp-router";
        const meta = {
          vocab_type: 2,
          n_vocab: 151_936,
          n_ctx_train: this.nCtxTrain,
          n_ctx: this.nCtx,
          n_embd: 4096,
          n_params: 27_000_000_000,
          size: 7_100_000_000,
        };
        if (key === "GET /v1/models" || key === "GET /models") {
          return () =>
            openAiModels(
              {
                meta,
                ...(router
                  ? {
                      status: { value: "loaded", args: ["-c", String(this.nCtx)] },
                      in_cache: true,
                      path: `/models/${this.modelId}.gguf`,
                    }
                  : {}),
              },
              "llamacpp",
            );
        }
        if (key === "GET /props") {
          return () => ({
            json: {
              default_generation_settings: {
                n_ctx: this.nCtx,
                params: { n_predict: -1, temperature: 0.8, reasoning_format: this.caps.reasoningFormat },
              },
              total_slots: 1,
              model_alias: this.modelId,
              model_path: `/models/${this.modelId}.gguf`,
              modalities: { vision: this.caps.vision, audio: false },
              chat_template: this.caps.chatTemplate,
              chat_template_caps: {
                supports_tools: this.caps.tools,
                supports_tool_calls: this.caps.tools,
                supports_parallel_tool_calls: this.caps.tools,
                supports_system_role: true,
                supports_reasoning_effort: this.caps.reasoning,
                reasoning_effort_levels: this.caps.reasoning ? this.caps.reasoningEffortLevels : [],
              },
              build_info: "b0000-mock",
            },
          });
        }
        if (key === "GET /health") return () => ({ json: { status: "ok" } });
        return undefined;
      }
      case "ollama": {
        const details = { format: "gguf", family: "qwen3", parameter_size: "30.5B", quantization_level: "Q4_K_M" };
        if (key === "GET /api/version") return () => ({ json: { version: "0.30.0" } });
        if (key === "GET /api/tags") {
          return () => ({
            json: {
              models: [
                {
                  name: this.modelId,
                  model: this.modelId,
                  modified_at: "2026-11-01T00:00:00Z",
                  size: 18_000_000_000,
                  digest: "sha256:mock",
                  details,
                },
              ],
            },
          });
        }
        if (key === "POST /api/show") {
          return () => ({
            json: {
              details,
              parameters: "num_ctx 8192",
              capabilities: [
                "completion",
                ...(this.caps.tools ? ["tools"] : []),
                ...(this.caps.reasoning ? ["thinking"] : []),
                ...(this.caps.vision ? ["vision"] : []),
              ],
              model_info: { "general.architecture": "qwen3", "qwen3.context_length": this.nCtxTrain },
            },
          });
        }
        if (key === "GET /api/ps") {
          return () => ({
            json: {
              models: [{ name: this.modelId, model: this.modelId, size: 18_000_000_000, context_length: this.nCtx }],
            },
          });
        }
        if (key === "GET /v1/models") return () => openAiModels({}, "library");
        if (key === "GET /") return () => ({ text: "Ollama is running" });
        return undefined;
      }
      case "lmstudio": {
        if (key === "GET /api/v1/models") {
          return () => ({
            json: {
              models: [
                {
                  type: "llm",
                  publisher: "mock",
                  key: this.modelId,
                  display_name: "Mock Model",
                  architecture: "qwen3",
                  quantization: { name: "Q4_K_M", bits_per_weight: 4 },
                  size_bytes: 18_000_000_000,
                  max_context_length: this.nCtxTrain,
                  loaded_instances: [{ id: this.modelId, config: { context_length: this.nCtx } }],
                  capabilities: {
                    vision: this.caps.vision,
                    trained_for_tool_use: this.caps.tools,
                    reasoning: this.caps.reasoning,
                  },
                },
              ],
            },
          });
        }
        if (key === "GET /api/v0/models") {
          return () => ({
            json: {
              object: "list",
              data: [
                {
                  id: this.modelId,
                  object: "model",
                  type: "llm",
                  state: "loaded",
                  max_context_length: this.nCtxTrain,
                  loaded_context_length: this.nCtx,
                },
              ],
            },
          });
        }
        if (key === "GET /v1/models") return () => openAiModels({}, "organization_owner");
        return undefined;
      }
      case "vllm": {
        if (key === "GET /version") return () => ({ json: { version: "0.33.0" } });
        if (key === "GET /v1/models")
          return () => openAiModels({ max_model_len: this.nCtx, root: this.modelId }, "vllm");
        if (key === "GET /health") return () => ({ text: "" });
        return undefined;
      }
      case "generic": {
        if (key === "GET /v1/models") return () => openAiModels();
        return undefined;
      }
      case "not-llm": {
        if (key === "GET /")
          return () => ({ json: { name: "Example Inventory API", version: "1.0.0", docs: "/docs" } });
        if (key === "GET /docs")
          return () => ({
            headers: { "Content-Type": "text/html; charset=utf-8" },
            text: "<html><body>Swagger UI</body></html>",
          });
        if (key === "GET /openapi.json")
          return () => ({
            json: { openapi: "3.1.0", info: { title: "Example Inventory API", version: "1.0.0" }, paths: {} },
          });
        if (key === "GET /items") return () => ({ json: { items: [] } });
        return undefined;
      }
    }
  }
}

/** Creates and starts a server in one call. */
export async function startMockOpenAIServer(options: MockOpenAIServerOptions = {}): Promise<MockOpenAIServer> {
  const server = new MockOpenAIServer(options);
  await server.start();
  return server;
}

// ---------------------------------------------------------------------------------------------------
// SSE client-side helper (for tests of the mock and for hosts that want to read a stream directly)
// ---------------------------------------------------------------------------------------------------

/** Parses an SSE body into its `data:` payloads (JSON-decoded, with the literal "[DONE]" kept as a string). */
export function parseSse(body: string): unknown[] {
  const out: unknown[] = [];
  for (const block of body.split("\n\n")) {
    const line = block.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "[DONE]") out.push("[DONE]");
    else {
      try {
        out.push(JSON.parse(payload));
      } catch {
        out.push(payload);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------------------------------

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Splits by code points so surrogate pairs (emoji, rare kanji) are never cut in half. */
function splitCodePoints(value: string, size: number): string[] {
  const points = Array.from(value);
  if (points.length === 0) return [];
  const step = Math.max(1, Math.floor(size));
  const out: string[] = [];
  for (let i = 0; i < points.length; i += step) out.push(points.slice(i, i + step).join(""));
  return out;
}
