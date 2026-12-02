// Unit tests of the scripted OpenAI-compatible mock itself (no Pi involved).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  delay,
  disconnect,
  finish,
  hang,
  httpError,
  lastUserText,
  MockOpenAIServer,
  messageText,
  noFinish,
  parseSse,
  raw,
  text,
  thinking,
  toolCall,
  toolNames,
  toolResults,
  usage,
} from "../mocks/openai-server";

interface Chunk {
  id?: string;
  model?: string;
  choices: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string | null;
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

let server: MockOpenAIServer;

beforeEach(async () => {
  server = new MockOpenAIServer();
  await server.start();
});

afterEach(async () => {
  await server.close();
});

function chat(body: Record<string, unknown> = {}, init: RequestInit = {}): Promise<Response> {
  return fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "mock-model",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi" }],
      ...body,
    }),
    ...init,
  });
}

async function chunksOf(response: Response): Promise<{ chunks: Chunk[]; done: boolean; rawItems: unknown[] }> {
  const items = parseSse(await response.text());
  return {
    chunks: items.filter((item): item is Chunk => typeof item === "object" && item !== null),
    done: items.at(-1) === "[DONE]",
    rawItems: items,
  };
}

describe("SSE framing", () => {
  it("streams text as content deltas, then finish, usage and [DONE]", async () => {
    server.enqueue([text("Hello, world!", { chunkSize: 5 })]);
    const response = await chat();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");

    const { chunks, done } = await chunksOf(response);
    expect(done).toBe(true);
    // role chunk first
    expect(chunks[0]?.choices[0]?.delta).toEqual({ role: "assistant", content: null });
    const content = chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta.content ?? "")).join("");
    expect(content).toBe("Hello, world!");
    const pieces = chunks.filter((chunk) => typeof chunk.choices[0]?.delta.content === "string");
    expect(pieces.map((chunk) => chunk.choices[0]?.delta.content)).toEqual(["Hello", ", wor", "ld!"]);
    // implicit finish_reason "stop", then a usage chunk with no choices
    const finishChunk = chunks.find((chunk) => chunk.choices[0]?.finish_reason);
    expect(finishChunk?.choices[0]?.finish_reason).toBe("stop");
    const last = chunks.at(-1);
    expect(last?.choices).toEqual([]);
    expect(last?.usage?.completion_tokens).toBeGreaterThan(0);
    expect(last?.usage?.total_tokens).toBe((last?.usage?.prompt_tokens ?? 0) + (last?.usage?.completion_tokens ?? 0));
    // every chunk carries the same id and echoes the requested model
    expect(new Set(chunks.map((chunk) => chunk.id))).toEqual(new Set(["chatcmpl-mock-1"]));
    expect(new Set(chunks.map((chunk) => chunk.model))).toEqual(new Set(["mock-model"]));
  });

  it("never splits a surrogate pair across chunks", async () => {
    server.enqueue([text("a😀b😀c", { chunkSize: 1 })]);
    const { chunks } = await chunksOf(await chat());
    const pieces = chunks
      .map((chunk) => chunk.choices[0]?.delta.content)
      .filter((piece) => typeof piece === "string" && piece.length > 0);
    expect(pieces).toEqual(["a", "😀", "b", "😀", "c"]);
  });

  it("streams reasoning through reasoning_content by default and other fields on request", async () => {
    server.enqueue(
      [thinking("hmm", { chunkSize: 2 }), text("ok")],
      [thinking("alt", { field: "reasoning" }), text("ok")],
    );
    const first = await chunksOf(await chat());
    expect(first.chunks.map((chunk) => chunk.choices[0]?.delta.reasoning_content ?? "").join("")).toBe("hmm");
    const second = await chunksOf(await chat());
    expect(second.chunks.map((chunk) => chunk.choices[0]?.delta.reasoning ?? "").join("")).toBe("alt");
  });

  it("streams tool calls as indexed deltas with fragmented arguments and finish_reason tool_calls", async () => {
    server.enqueue([
      toolCall("read", { path: "a.txt" }, { id: "call_1", fragmentSize: 4 }),
      toolCall("bash", { command: "ls" }),
    ]);
    const { chunks } = await chunksOf(await chat());
    const deltas = chunks.flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? []);

    const firstCall = deltas.filter((delta) => delta.index === 0);
    expect(firstCall[0]).toEqual({
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "read", arguments: "" },
    });
    expect(firstCall.slice(1).every((delta) => delta.id === undefined && delta.function?.name === undefined)).toBe(
      true,
    );
    expect(firstCall.length).toBeGreaterThan(2);
    expect(JSON.parse(firstCall.map((delta) => delta.function?.arguments ?? "").join(""))).toEqual({ path: "a.txt" });

    const secondCall = deltas.filter((delta) => delta.index === 1);
    expect(secondCall[0]?.id).toBe("call_mock_1_1");
    expect(JSON.parse(secondCall.map((delta) => delta.function?.arguments ?? "").join(""))).toEqual({ command: "ls" });

    expect(chunks.find((chunk) => chunk.choices[0]?.finish_reason)?.choices[0]?.finish_reason).toBe("tool_calls");
  });

  it("honors explicit finish, noFinish, usage and raw steps", async () => {
    server.enqueue(
      [
        text("cut"),
        finish("length"),
        usage({ prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } }),
      ],
      [text("no reason"), noFinish()],
      [raw('{"choices":[{"index":0,"delta":{"content":"RAW"},"finish_reason":null}]}'), raw("{broken json")],
    );

    const first = await chunksOf(await chat());
    expect(first.chunks.find((chunk) => chunk.choices[0]?.finish_reason)?.choices[0]?.finish_reason).toBe("length");
    expect(first.chunks.at(-1)?.usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 3,
      total_tokens: 13,
      prompt_tokens_details: { cached_tokens: 4 },
    });

    const second = await chunksOf(await chat());
    expect(second.chunks.some((chunk) => chunk.choices[0]?.finish_reason)).toBe(false);
    expect(second.done).toBe(true);

    const third = await chunksOf(await chat());
    expect(third.rawItems).toContain("{broken json");
    expect(third.chunks.some((chunk) => chunk.choices[0]?.delta.content === "RAW")).toBe(true);
  });

  it("omits the usage chunk when the client did not ask for it", async () => {
    server.enqueue([text("x")]);
    const { chunks } = await chunksOf(await chat({ stream_options: undefined }));
    expect(chunks.some((chunk) => chunk.usage !== undefined)).toBe(false);
  });

  it("answers non-streaming requests with one aggregated completion", async () => {
    server.enqueue([thinking("r"), text("answer"), toolCall("read", { path: "x" }, { id: "c1" })]);
    const response = await chat({ stream: false });
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = (await response.json()) as {
      choices: Array<{
        message: { content: string; reasoning_content: string; tool_calls: unknown[] };
        finish_reason: string;
      }>;
      usage: { total_tokens: number };
    };
    expect(body.choices[0]?.message.content).toBe("answer");
    expect(body.choices[0]?.message.reasoning_content).toBe("r");
    expect(body.choices[0]?.message.tool_calls).toEqual([
      { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"x"}' } },
    ]);
    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
    expect(body.usage.total_tokens).toBeGreaterThan(0);
  });
});

describe("failures", () => {
  it("answers scripted HTTP errors with the given status, body and headers", async () => {
    server.enqueue([httpError(429, { error: { message: "slow down" } }, { "Retry-After": "2" })], [httpError(500)]);
    const first = await chat();
    expect(first.status).toBe(429);
    expect(first.headers.get("retry-after")).toBe("2");
    expect(await first.json()).toEqual({ error: { message: "slow down" } });
    const second = await chat();
    expect(second.status).toBe(500);
    expect(((await second.json()) as { error: { message: string } }).error.message).toContain("scripted HTTP 500");
  });

  it("answers 400 with a clear message when no turn is scripted, and records the request as unscripted", async () => {
    const response = await chat();
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain(
      "no scripted turn left",
    );
    expect(server.requests[0]?.scripted).toBe(false);
  });

  it("uses the fallback turn once the queue is empty", async () => {
    server.setFallback([text("fallback")]);
    const { chunks } = await chunksOf(await chat());
    expect(chunks.map((chunk) => chunk.choices[0]?.delta.content ?? "").join("")).toBe("fallback");
    expect(server.requests[0]?.scripted).toBe(true);
  });

  it("drops the connection mid-stream on disconnect()", async () => {
    server.enqueue([text("partial"), disconnect()]);
    const response = await chat();
    await expect(response.text()).rejects.toThrow();
  });

  it("keeps the stream open on hang() until the client aborts, and marks the request aborted", async () => {
    server.enqueue([text("waiting"), hang()]);
    const controller = new AbortController();
    const response = await chat({}, { signal: controller.signal });
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toContain("data:");
    controller.abort();
    await expect(reader?.read()).rejects.toThrow();
    await server.requests[0]?.done;
    expect(server.requests[0]?.aborted).toBe(true);
  });

  it("ends hanging streams when the server closes", async () => {
    server.enqueue([hang()]);
    const response = await chat();
    const pending = response.text();
    await server.waitForRequest(1);
    await server.close();
    await expect(pending).rejects.toThrow();
  });

  it("requires the API key when one is configured", async () => {
    server.apiKey = "secret";
    server.enqueue([text("ok")]);
    expect((await chat()).status).toBe(401);
    expect((await fetch(`${server.url}/v1/models`)).status).toBe(401);
    const ok = await chat({}, { headers: { "Content-Type": "application/json", Authorization: "Bearer secret" } });
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it("rejects a body that is not JSON", async () => {
    const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", body: "nope" });
    expect(response.status).toBe(400);
  });
});

describe("request recording and responders", () => {
  it("records bodies and exposes inspection helpers", async () => {
    server.enqueue([text("one")], [text("two")]);
    await (
      await chat({
        messages: [
          { role: "system", content: "sys" },
          {
            role: "user",
            content: [
              { type: "text", text: "part A " },
              { type: "text", text: "part B" },
            ],
          },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "c1", content: "tool output" },
          { role: "user", content: "final question" },
        ],
        tools: [{ type: "function", function: { name: "read", parameters: {} } }],
        temperature: 0.2,
      })
    ).text();
    await (await chat()).text();

    expect(server.requests).toHaveLength(2);
    const first = server.requests[0];
    if (!first) throw new Error("no request");
    expect(first.index).toBe(1);
    expect(first.body.temperature).toBe(0.2);
    expect(JSON.parse(first.rawBody)).toEqual(first.body);
    expect(lastUserText(first)).toBe("final question");
    expect(messageText(first.messages[1])).toBe("part A part B");
    expect(toolResults(first)).toEqual([{ toolCallId: "c1", text: "tool output" }]);
    expect(toolNames(first)).toEqual(["read"]);
    expect(server.lastRequest().index).toBe(2);
    expect(server.pendingTurns).toBe(0);
  });

  it("lets a responder function branch on what was sent", async () => {
    server.enqueue((request) => [text(`you said: ${lastUserText(request)}`)]);
    const { chunks } = await chunksOf(await chat({ messages: [{ role: "user", content: "ping" }] }));
    expect(chunks.map((chunk) => chunk.choices[0]?.delta.content ?? "").join("")).toBe("you said: ping");
  });

  it("waitForRequest resolves for past and future requests and times out otherwise", async () => {
    server.enqueue([delay(20), text("late")]);
    const waiting = server.waitForRequest(1);
    const response = chat();
    expect((await waiting).index).toBe(1);
    await (await response).text();
    expect((await server.waitForRequest(1)).index).toBe(1);
    await expect(server.waitForRequest(2, 30)).rejects.toThrow(/did not arrive/);
  });

  it("reset() clears the queue and the recordings", async () => {
    server.enqueue([text("a")], [text("b")]);
    await (await chat()).text();
    server.reset();
    expect(server.requests).toHaveLength(0);
    expect(server.pendingTurns).toBe(0);
  });
});

describe("personalities (auxiliary endpoints for server detection)", () => {
  const get = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${server.url}${path}`, init);
    const body = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = body;
    }
    return { status: response.status, body: parsed as Record<string, unknown> };
  };

  it("llama.cpp: /props with chat_template_caps, /v1/models with meta.n_ctx, /health", async () => {
    server.nCtx = 65_536;
    server.caps = { ...server.caps, vision: true, reasoningFormat: "none" };
    const props = await get("/props");
    expect(props.body).toMatchObject({
      default_generation_settings: { n_ctx: 65_536, params: { reasoning_format: "none" } },
      chat_template_caps: { supports_tools: true, supports_reasoning_effort: true },
      modalities: { vision: true },
    });
    expect(props.body.build_info).toBeTypeOf("string");
    const models = await get("/v1/models");
    expect(models.body).toMatchObject({ data: [{ id: "mock-model", meta: { n_ctx: 65_536, n_ctx_train: 131_072 } }] });
    expect((models.body.data as Array<Record<string, unknown>>)[0]?.status).toBeUndefined();
    expect((await get("/health")).body).toEqual({ status: "ok" });
    expect((await get("/api/version")).status).toBe(404);
    expect(server.auxRequests.map((request) => request.path)).toEqual([
      "/props",
      "/v1/models",
      "/health",
      "/api/version",
    ]);
  });

  it("llama.cpp router: models carry a status", async () => {
    server.personality = "llamacpp-router";
    const models = await get("/models");
    expect((models.body.data as Array<{ status?: { value: string } }>)[0]?.status?.value).toBe("loaded");
  });

  it("Ollama: /api/version, /api/tags, /api/show, /api/ps and no /props", async () => {
    server.personality = "ollama";
    expect((await get("/api/version")).body).toHaveProperty("version");
    expect((await get("/api/tags")).body).toMatchObject({ models: [{ name: "mock-model" }] });
    const show = await get("/api/show", { method: "POST", body: JSON.stringify({ model: "mock-model" }) });
    expect(show.body.capabilities).toEqual(expect.arrayContaining(["completion", "tools", "thinking"]));
    expect(show.body.model_info).toMatchObject({ "general.architecture": "qwen3", "qwen3.context_length": 131_072 });
    expect((await get("/api/ps")).body).toMatchObject({ models: [{ context_length: 32_768 }] });
    expect((await get("/props")).status).toBe(404);
    expect((await get("/v1/models")).status).toBe(200);
  });

  it("LM Studio: /api/v1/models with loaded_instances", async () => {
    server.personality = "lmstudio";
    const models = await get("/api/v1/models");
    expect(models.body).toMatchObject({
      models: [
        { key: "mock-model", max_context_length: 131_072, loaded_instances: [{ config: { context_length: 32_768 } }] },
      ],
    });
    expect((await get("/api/v0/models")).body).toMatchObject({ data: [{ loaded_context_length: 32_768 }] });
  });

  it("vLLM: /version and max_model_len", async () => {
    server.personality = "vllm";
    expect((await get("/version")).body).toHaveProperty("version");
    expect((await get("/v1/models")).body).toMatchObject({ data: [{ max_model_len: 32_768 }] });
  });

  it("generic: only /v1/models", async () => {
    server.personality = "generic";
    expect((await get("/v1/models")).status).toBe(200);
    expect((await get("/props")).status).toBe(404);
    expect((await get("/api/version")).status).toBe(404);
  });

  it("not-llm: an unrelated JSON API that must not be detected as a model server", async () => {
    server.personality = "not-llm";
    expect((await get("/")).body).toHaveProperty("docs");
    const models = await get("/v1/models");
    expect(models.status).toBe(404);
    expect(models.body).toEqual({ detail: "Not Found" });
    expect((await chat()).status).toBe(404);
    expect(server.requests).toHaveLength(0);
  });

  it("lets a test override any route", async () => {
    server.route("GET", "/props", () => ({ status: 503, json: { error: { message: "Loading model" } } }));
    expect(await get("/props")).toEqual({ status: 503, body: { error: { message: "Loading model" } } });
  });
});
