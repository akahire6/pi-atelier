#!/usr/bin/env node
// A scripted stand-in for `pi --mode rpc`, for host unit tests that must not start the real Pi.
// It speaks the same JSONL framing on stdin/stdout and follows a JSON script (see fake-pi.ts for the
// typed script format and helpers). Plain JavaScript so it can be spawned directly with `node`.
//
//   FAKE_PI_SCRIPT=/path/to/script.json node test/mocks/fake-pi-cli.mjs --mode rpc
//
// Test-only command: {"type":"__received"} returns every command received so far plus argv and PI* / GIT_CONFIG_* env.
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

const DEFAULT_MODEL = {
  id: "fake-model",
  name: "Fake Model",
  api: "openai-completions",
  provider: "fake",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32768,
  maxTokens: 4096,
};

/**
 * Runs the fake Pi protocol loop on the given streams.
 * @param {object} options
 * @param {import("node:stream").Readable} options.input   what the host writes (Pi's stdin)
 * @param {import("node:stream").Writable} options.output  what the host reads (Pi's stdout)
 * @param {import("node:stream").Writable} [options.errorOutput] Pi's stderr
 * @param {object} [options.script]
 * @param {(code: number | null, signal: string | null) => void} options.exit called once when the fake "process" ends
 * @param {string[]} [options.argv]
 * @param {Record<string, string | undefined>} [options.env]
 */
export function runFakePi({ input, output, errorOutput, script = {}, exit, argv = [], env = {} }) {
  const received = [];
  const uiWaiters = new Map();
  const promptQueue = [...(script.prompts ?? [])];
  const cannedCursor = new Map();
  let hung = false;
  let ended = false;
  let running = 0;
  let runToken = 0;

  const write = (record) => {
    if (ended) return;
    output.write(`${JSON.stringify(record)}\n`);
  };
  const respond = (command, payload) => {
    write({
      ...(command.id !== undefined ? { id: command.id } : {}),
      type: "response",
      command: command.type,
      ...payload,
    });
  };
  const end = (code, signal) => {
    if (ended) return;
    ended = true;
    for (const waiter of uiWaiters.values()) waiter({ cancelled: true });
    uiWaiters.clear();
    exit(code, signal);
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function runActions(actions, token) {
    for (const action of actions ?? []) {
      if (ended || hung) return;
      if (token !== undefined && token !== runToken) return; // aborted
      switch (action.do) {
        case "emit":
          write(action.record);
          break;
        case "delay":
          await sleep(action.ms ?? 0);
          break;
        case "ui": {
          const request = { type: "extension_ui_request", ...action.request };
          const wait = action.wait ?? DIALOG_METHODS.has(String(request.method));
          let answer;
          if (wait) {
            answer = new Promise((resolve) => uiWaiters.set(String(request.id), resolve));
          }
          write(request);
          if (wait) {
            const response = await answer;
            if (ended) return;
            write({ type: "fake_ui_result", id: request.id, response });
          }
          break;
        }
        case "garbage":
          output.write(`${action.text ?? "this is not json"}\n`);
          break;
        case "raw":
          output.write(action.text ?? "");
          break;
        case "stderr":
          errorOutput?.write(action.text ?? "");
          break;
        case "exit":
          end(action.code ?? 0, null);
          return;
        case "crash":
          errorOutput?.write(action.message ?? "fake-pi: simulated crash\n");
          end(null, "SIGKILL");
          return;
        case "hang":
          hung = true;
          return;
        default:
          errorOutput?.write(`fake-pi: unknown action ${JSON.stringify(action)}\n`);
      }
    }
  }

  function canned(type) {
    const entry = script.responses?.[type];
    if (entry === undefined) return undefined;
    if (!Array.isArray(entry)) return entry;
    const index = cannedCursor.get(type) ?? 0;
    cannedCursor.set(type, index + 1);
    return entry[Math.min(index, entry.length - 1)];
  }

  function defaultState() {
    return {
      model: DEFAULT_MODEL,
      thinkingLevel: "off",
      isStreaming: running > 0,
      isCompacting: false,
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      sessionId: "00000000-0000-7000-8000-000000000000",
      autoCompactionEnabled: true,
      messageCount: 0,
      pendingMessageCount: 0,
      ...(script.state ?? {}),
    };
  }

  function startPrompt(command) {
    const entry = promptQueue.shift() ?? script.defaultPrompt;
    if (entry?.fail) {
      respond(command, { success: false, error: entry.fail });
      return;
    }
    const actions = entry?.actions ?? [
      { do: "emit", record: { type: "agent_start" } },
      { do: "emit", record: { type: "agent_end", messages: [], willRetry: false } },
      { do: "emit", record: { type: "agent_settled" } },
    ];
    const disposition = entry?.disposition ?? "started";
    respond(command, { success: true, data: { disposition } });
    const token = ++runToken;
    running++;
    runActions(actions, token).finally(() => {
      running--;
    });
  }

  function handle(command) {
    const type = command.type;
    if (type === "extension_ui_response") {
      const waiter = uiWaiters.get(String(command.id));
      if (waiter) {
        uiWaiters.delete(String(command.id));
        const { type: _type, id: _id, ...payload } = command;
        waiter(payload);
      }
      return;
    }
    if (type === "__received") {
      const piEnv = Object.fromEntries(
        Object.entries(env).filter(([key]) => key.startsWith("PI") || key.startsWith("GIT_CONFIG_")),
      );
      respond(command, { success: true, data: { received, argv, env: piEnv } });
      return;
    }

    const override = canned(type);
    if (override !== undefined) {
      if (override.actions) void runActions(override.actions, undefined);
      if (override.noResponse) return;
      respond(command, {
        success: override.success ?? true,
        ...(override.data !== undefined ? { data: override.data } : {}),
        ...(override.error !== undefined ? { error: override.error } : {}),
      });
      return;
    }

    switch (type) {
      case "prompt":
        startPrompt(command);
        return;
      case "steer":
      case "follow_up":
        respond(command, { success: true, data: { disposition: "queued" } });
        return;
      case "abort": {
        const wasRunning = running > 0;
        runToken++; // stops the running prompt's remaining actions
        for (const waiter of uiWaiters.values()) waiter({ cancelled: true });
        uiWaiters.clear();
        if (wasRunning) {
          write({ type: "agent_end", messages: [], willRetry: false });
          write({ type: "agent_settled" });
        }
        respond(command, { success: true });
        return;
      }
      case "get_state":
        respond(command, { success: true, data: defaultState() });
        return;
      case "get_messages":
        respond(command, { success: true, data: { messages: script.messages ?? [] } });
        return;
      case "get_commands":
        respond(command, { success: true, data: { commands: script.commands ?? [] } });
        return;
      case "get_available_models":
        respond(command, { success: true, data: { models: script.models ?? [DEFAULT_MODEL] } });
        return;
      case "get_entries":
        respond(command, { success: true, data: { entries: script.entries ?? [], leafId: script.leafId ?? null } });
        return;
      case "get_tree":
        respond(command, { success: true, data: { tree: script.tree ?? [], leafId: script.leafId ?? null } });
        return;
      case "get_session_stats":
        respond(command, {
          success: true,
          data: script.stats ?? {
            sessionId: defaultState().sessionId,
            userMessages: 0,
            assistantMessages: 0,
            toolCalls: 0,
            toolResults: 0,
            totalMessages: 0,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            cost: 0,
            contextUsage: { tokens: 0, contextWindow: DEFAULT_MODEL.contextWindow, percent: 0 },
          },
        });
        return;
      case "clear_queue":
        respond(command, { success: true, data: { steering: [], followUp: [] } });
        return;
      case "set_model":
      case "set_thinking_level":
      case "set_session_name":
      case "set_auto_compaction":
      case "set_auto_retry":
      case "set_steering_mode":
      case "set_follow_up_mode":
      case "abort_retry":
      case "abort_bash":
        respond(command, { success: true });
        return;
      default:
        respond(command, { success: false, error: `Unknown command: ${type}` });
    }
  }

  // LF-only framing, like Pi.
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const onLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || ended || hung) return;
    let command;
    try {
      command = JSON.parse(line);
    } catch (error) {
      write({ type: "response", command: "parse", success: false, error: `Failed to parse command: ${error.message}` });
      return;
    }
    received.push(command);
    handle(command);
  };
  input.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      onLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  });
  // Closing stdin is Pi's orderly shutdown request.
  input.on("end", () => {
    if (!hung) end(script.exitCodeOnStdinClose ?? 0, null);
  });

  void runActions(script.startup, undefined);

  return {
    received,
    /** Ends the fake process as if it had been killed. */
    kill(signal = "SIGTERM") {
      end(null, signal);
    },
  };
}

// ---- CLI entry ---------------------------------------------------------------------------------------
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const scriptPath = process.env.FAKE_PI_SCRIPT;
  const script = scriptPath ? JSON.parse(fs.readFileSync(scriptPath, "utf8")) : {};

  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${script.version ?? "1.0.2"}\n`);
    process.exit(0);
  }
  if (script.failStartup) {
    process.stderr.write(script.failStartup.stderr ?? "fake-pi: startup failed\n");
    process.exit(script.failStartup.code ?? 1);
  }

  runFakePi({
    input: process.stdin,
    output: process.stdout,
    errorOutput: process.stderr,
    script,
    argv: args,
    env: process.env,
    exit: (code, signal) => {
      if (signal) {
        // Die the way a killed process does, so the parent sees a signal rather than an exit code.
        process.kill(process.pid, signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
        return;
      }
      // Let pending stdout writes flush before exiting.
      process.stdout.write("", () => process.exit(code ?? 0));
    },
  });
}
