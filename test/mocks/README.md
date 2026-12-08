# Test doubles

Everything needed to test Pi Atelier without a real model and without touching the real `~/.pi/agent`.

| File | What it is |
|---|---|
| `openai-server.ts` | Scripted OpenAI-compatible server: plays model "turns" as SSE, records every request, imitates llama.cpp / Ollama / LM Studio / vLLM for detection |
| `pi-harness.ts` | Starts the **real** Pi (pinned devDependency, or `PIA_TEST_PI_BIN`) in RPC mode inside a temp sandbox, with a small client |
| `fake-pi.ts`, `fake-pi-cli.mjs` | Scripted stand-in for the Pi process, for host unit tests |
| `fake-search.ts` | Fake Brave / Tavily / Exa / SearXNG APIs and a static page server |
| `fake-mcp.mjs` | Minimal stdio MCP server (two tools) |
| `lines.ts` | LF-only JSONL line splitter used by the above |
| `vscode.ts` | Stub of the `vscode` module for unit tests (owned by the integrator) |

Run: `npx vitest run test/unit` (unit), `npm run test:e2e` (real Pi + mock model).

## End-to-end test in 20 lines

```ts
import { afterEach, beforeEach, expect, it } from "vitest";
import { type MockOpenAIServer, startMockOpenAIServer, text, toolCall, toolResults } from "../mocks/openai-server";
import { PiHarness } from "../mocks/pi-harness";

let server: MockOpenAIServer;
let pi: PiHarness | undefined;
beforeEach(async () => { server = await startMockOpenAIServer(); });
afterEach(async () => { await pi?.dispose(); pi = undefined; await server.close(); });

it("reads a file and answers", async () => {
  server.enqueue(
    [toolCall("read", { path: "notes.txt" })],                       // turn 1: the model asks for a tool
    (request) => [text(`It says: ${toolResults(request)[0]?.text}`)], // turn 2: computed from what Pi sent
  );
  pi = await PiHarness.start({ baseUrl: server.baseUrl, files: { "notes.txt": "hello\n" } });

  const outcome = await pi.promptAndSettle("Read notes.txt");

  expect(outcome.text).toContain("It says: hello");
  expect(server.requests).toHaveLength(2);
});
```

`test/e2e/smoke.test.ts` has more examples (thinking, parallel tools, hooks and dialogs, abort, retries, MCP)
and documents the event order Pi emits. Read its header comment before writing code that depends on ordering.

## `openai-server.ts`

A **turn** is the model's whole answer to one request: a list of steps, or a function `(request) => steps`.
Each chat request consumes the next queued turn.

| Step | Effect |
|---|---|
| `text(str, { chunkSize, delayMs })` | assistant text deltas (chunks are in code points, default 16) |
| `thinking(str, { field })` | reasoning deltas (`reasoning_content` by default, as llama.cpp sends them) |
| `toolCall(name, args, { id, fragmentSize, rawArguments })` | one tool call; several in a turn are parallel calls |
| `finish(reason)` | explicit `finish_reason`; otherwise `tool_calls` if the turn made calls, else `stop` |
| `noFinish()` | end the stream without any `finish_reason` |
| `usage({ prompt_tokens, completion_tokens, … })` | token usage of the trailing chunk; otherwise estimated |
| `httpError(status, body, headers)` | answer with an HTTP error (must be the first step) |
| `disconnect()` / `hang()` | cut the connection mid-stream / stall until the client aborts |
| `delay(ms)` / `raw(data)` | wait / write one raw SSE payload (malformed-chunk tests) |

Inspection: `server.requests` (each has `body`, `messages`, `tools`, `headers`, `aborted`, `scripted`),
`server.lastRequest()`, `await server.waitForRequest(n)`, and the helpers `lastUserText`, `toolResults`,
`toolNames`, `messagesByRole`, `messageText`. Recording the exact `messages` / `tools` is what makes the
"transparency" test possible: run the same script with and without our extensions and compare.

When the queue is empty the server answers **HTTP 400** with a clear message (Pi does not retry 400, so a
missing turn fails fast). Use `server.setFallback(turn)` for an "always answer this" model.

Detection endpoints: set `personality` to `llamacpp` (default), `llamacpp-router`, `ollama`, `lmstudio`,
`vllm`, `generic` or `not-llm` (an unrelated JSON API that must *not* be detected). Tune `nCtx`, `nCtxTrain`,
`caps` and `apiKey`, or replace any route with `server.route("GET", "/props", () => ({ json: … }))`.
Probes are recorded in `server.auxRequests`.

## `pi-harness.ts`

`PiHarness.start(options)` creates a sandbox (temp agent dir, temp workspace as cwd, temp `HOME`), writes a
`models.json` pointing at `baseUrl` with llama.cpp compat flags, starts `pi --mode rpc`, and waits until Pi
answers `get_state`.

- **Safety**: `assertNotRealPiHome()` throws before anything is spawned if the agent dir or workspace is the
  real `~/.pi` or inside it. The environment is rebuilt from an allow-list (no provider keys, `PI_OFFLINE=1`,
  `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0`), and every proxy variable points at a closed local port
  (`OFFLINE_PROXY_ENV`), so Pi and the tools it runs reach localhost (the mock servers) and nothing else.
- Options: `files`, `extensions` (`-e`), `args`, `session: "none" | "persist"`, `model` (context window,
  reasoning, compat…), `settings`, `mcpJson`, `agentFiles`, `env`, `onUiRequest`, `sandbox` (reuse one to
  restart Pi on the same session), `keep`.
- Client: `send(cmd)` → response, `request(cmd)` → `data` or throws, `prompt(text)`, `waitForSettled()`,
  `promptAndSettle(text)` → `{ data, records, text }`, `waitFor(predicate, { since })`, `waitForUi()`,
  `respondUi(id, payload)`, `onEvent()`, `events()`, `mark()`, `records`, `uiRequests`, `stderr`, `kill()`,
  `dispose()` (closes stdin, escalates to SIGTERM / SIGKILL, deletes the sandbox).
- `since`: records accumulate for the whole process life. Take `const m = pi.mark()` before an action and pass
  `{ since: m }` so you do not match an event from an earlier prompt. `waitForSettled()` defaults to the
  latest `prompt()`.
- One-shot commands: `createPiSandbox(options)` + `runPiCli(sandbox, ["mcp", "list", "--json"])`.
- Helpers: `builtExtension("bridge")` (needs a development build, `npm run build`: it refuses a production
  build, which has no test hooks), `fakeMcpServerConfig()`,
  `collectText`, `collectThinking`, `recordTypes`, `piVersion()`.
- **Which Pi**: the pinned devDependency, unless `PIA_TEST_PI_BIN` names another `pi` executable (for example
  `.cache/pi-1.7.0/node_modules/.bin/pi`; `npm run test:pi-compat` installs versions there). Never hard-code
  `node_modules/.bin/pi` or a version in a test: use `piBinPath()` for code that spawns Pi itself (the host
  launcher), `piCommand()` (`{ command, prefixArgs }`) for `PiCliCommand`, and `piVersion()` for the version.

Pi needs nothing in the agent dir beyond `models.json` and `settings.json` (`defaultProvider`,
`defaultModel`); it creates `auth.json` and `models-store.json` itself. To keep retry tests fast set
`settings: { retry: { baseDelayMs: 50 } }`.

## `fake-pi.ts`

For host code that manages the process (spawn, framing, correlation, crash handling) where the real Pi would
be slow or cannot produce the failure you need.

```ts
const pi = createInProcessFakePi({
  prompts: [{ actions: fakeRuns.text("hi", "Hello!") }],
  responses: { set_model: { success: false, error: "Model not found: x/y" } },
});
pi.stdin.write('{"id":"1","type":"prompt","message":"hi"}\n'); // read records from pi.stdout
```

- `createInProcessFakePi(script)` — in-memory streams; `spawnFakePi(script, args)` — a real child process;
  `fakePiCommand(script)` — `{ command, args, env }` for code that spawns Pi itself.
- Script: `state`, `messages`, `commands`, `models`, `entries`, `prompts[]` (one per `prompt` command),
  `responses` (canned answers per command type, `noResponse` to test timeouts), `startup` actions,
  `failStartup` (exit before speaking), `version` (for `--version`).
- Actions: `fake.emit`, `fake.delay`, `fake.ui` (dialogs wait for the `extension_ui_response` and then emit
  `{ type: "fake_ui_result", id, response }`), `fake.garbage`, `fake.raw`, `fake.stderr`, `fake.exit`,
  `fake.crash`, `fake.hang`. `fakeRuns.text` / `fakeRuns.toolWithDialog` give sequences in Pi's real order.
- Built in: unknown command → `Unknown command: <type>`, bad JSON → the `parse` error response, `abort`
  stops the running prompt and settles, closing stdin exits with code 0.
- Test-only command `{"type":"__received"}` returns the commands received, `argv` and `PI*` env variables.

## `fake-search.ts`

```ts
const pages = await startFakePages();
const search = await startFakeSearch({ apiKey: "k", resultBaseUrl: pages.url });
// Brave: GET `${search.braveBaseUrl}/res/v1/web/search?q=…` with header X-Subscription-Token: k
```

- Brave at its real paths (`/res/v1/web/search`, `/res/v1/llm/context`); Tavily under `/tavily`, Exa under
  `/exa`, SearXNG under `/searxng` (`searxngJsonEnabled: false` reproduces the 403 of a default install).
- `setResults()`, `rateLimit(n)` (429 with `Retry-After`), `failNext(n, status)`, `requests`.
- Pages: `/article`, `/long?n=`, `/plain`, `/json`, `/pdf`, `/sjis` (Shift_JIS), `/inject` (instruction-shaped
  text), `/redirect`, `/redirect-chain?n=`, `/redirect-loop`, `/redirect-to?url=`, `/status/<code>`,
  `/slow?ms=`, `/big?kb=`, `/empty`, plus `setPage(path, page)`.
- Both servers listen on `127.0.0.1`, which an SSRF guard blocks by design: tests of the web tools must
  allow the fake origin explicitly (and should also test that it is blocked by default).

## `fake-mcp.mjs`

Stdio MCP server speaking newline-delimited JSON-RPC (protocol `2025-11-25`, what Pi 1.0.2 sends):
`lookup_note` (`readOnlyHint: true`) and `save_note` (no annotations).

```ts
pi = await PiHarness.start({
  baseUrl: server.baseUrl,
  mcpJson: { mcpServers: { notes: fakeMcpServerConfig({ exposure: "direct", env: { FAKE_MCP_LOG: logFile } }) } },
});
// the model can now call mcp__notes__lookup_note
```

Environment: `FAKE_MCP_LOG` (one JSON line per request, to assert on calls), `FAKE_MCP_FAIL_START=1`,
`FAKE_MCP_EXTRA_TOOLS=<n>`, `FAKE_MCP_SLOW_MS=<ms>`.
