// Typed script format and launch helpers for the fake Pi process (fake-pi-cli.mjs).
// Use it in host unit tests that need "a Pi" without starting the real one:
//   * `spawnFakePi(script)`        a real child process (most faithful: real pipes, real exit codes/signals)
//   * `fakePiCommand(script)`      just the command line + env, for code that spawns Pi itself
//   * `createInProcessFakePi(...)` in-memory streams, no process at all (fastest)
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { runFakePi } from "./fake-pi-cli.mjs";

export const FAKE_PI_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-pi-cli.mjs");

// ---------------------------------------------------------------------------------------------------
// Script format (must stay JSON-serializable: it is handed to the child process as a file)
// ---------------------------------------------------------------------------------------------------

export type FakePiAction =
  /** Write one record to stdout (an event, or any JSON you like). */
  | { do: "emit"; record: Record<string, unknown> }
  | { do: "delay"; ms: number }
  /**
   * Emit an `extension_ui_request`. Dialog methods (select / confirm / input / editor) wait for the matching
   * `extension_ui_response`, then emit `{ type: "fake_ui_result", id, response }` so a test can see the answer.
   */
  | { do: "ui"; request: { id: string; method: string; [key: string]: unknown }; wait?: boolean }
  /** Write a line that is not JSON. */
  | { do: "garbage"; text?: string }
  /** Write bytes verbatim (no newline added): partial records, CRLF, U+2028 inside strings, … */
  | { do: "raw"; text: string }
  | { do: "stderr"; text: string }
  | { do: "exit"; code?: number }
  /** Die as if killed (the parent sees a signal, not an exit code). */
  | { do: "crash"; message?: string }
  /** Stop reading and writing forever, but stay alive. */
  | { do: "hang" };

export interface FakePromptScript {
  /** Default "started". */
  disposition?: "started" | "queued" | "handled";
  /** What happens after the prompt is accepted. Default: agent_start, agent_end, agent_settled. */
  actions?: FakePiAction[];
  /** Answer the prompt with `success: false` and this error instead. */
  fail?: string;
}

export interface FakeCannedResponse {
  success?: boolean;
  data?: unknown;
  error?: string;
  /** Never answer this command (to test host-side timeouts). */
  noResponse?: boolean;
  /** Actions to run when the command arrives. */
  actions?: FakePiAction[];
}

export interface FakePiScript {
  /** Reported by `--version`. Default "1.0.2". */
  version?: string;
  /** Make the process exit immediately at startup (before any protocol), like a failed extension load. */
  failStartup?: { code?: number; stderr?: string };
  /** Actions run as soon as the process starts (e.g. a bridge hello status). */
  startup?: FakePiAction[];
  /** Merged over the default `get_state` data. */
  state?: Record<string, unknown>;
  messages?: unknown[];
  commands?: unknown[];
  models?: unknown[];
  entries?: unknown[];
  tree?: unknown[];
  leafId?: string | null;
  stats?: unknown;
  /** One entry is consumed per `prompt` command. */
  prompts?: FakePromptScript[];
  /** Used when `prompts` is exhausted. */
  defaultPrompt?: FakePromptScript;
  /**
   * Canned responses by command type. They take precedence over the built-in behavior.
   * An array is consumed one per call; its last element repeats.
   */
  responses?: Record<string, FakeCannedResponse | FakeCannedResponse[]>;
  /** Exit code when the host closes stdin. Default 0. */
  exitCodeOnStdinClose?: number;
}

// ---------------------------------------------------------------------------------------------------
// Action builders and realistic event sequences
// ---------------------------------------------------------------------------------------------------

export const fake = {
  emit: (record: Record<string, unknown>): FakePiAction => ({ do: "emit", record }),
  delay: (ms: number): FakePiAction => ({ do: "delay", ms }),
  ui: (request: { id: string; method: string; [key: string]: unknown }, wait?: boolean): FakePiAction => ({
    do: "ui",
    request,
    ...(wait === undefined ? {} : { wait }),
  }),
  garbage: (text?: string): FakePiAction => ({ do: "garbage", ...(text === undefined ? {} : { text }) }),
  raw: (text: string): FakePiAction => ({ do: "raw", text }),
  stderr: (text: string): FakePiAction => ({ do: "stderr", text }),
  exit: (code = 0): FakePiAction => ({ do: "exit", code }),
  crash: (message?: string): FakePiAction => ({ do: "crash", ...(message === undefined ? {} : { message }) }),
  hang: (): FakePiAction => ({ do: "hang" }),
};

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

function assistantMessage(content: unknown[], stopReason = "stop"): Record<string, unknown> {
  return {
    role: "assistant",
    content,
    stopReason,
    usage: ZERO_USAGE,
    provider: "fake",
    model: "fake-model",
    timestamp: 0,
  };
}

function update(event: Record<string, unknown>): FakePiAction {
  return fake.emit({ type: "message_update", assistantMessageEvent: event, usage: ZERO_USAGE });
}

/**
 * Event sequences in the order the real Pi 1.0.2 emits them (verified by test/e2e/smoke.test.ts).
 * The payloads are simplified: enough for a host to reduce, not byte-identical to Pi.
 */
export const fakeRuns = {
  /** A plain assistant text answer: agent_start … agent_settled. */
  text(userText: string, answer: string, options: { chunkSize?: number; delayMs?: number } = {}): FakePiAction[] {
    const size = options.chunkSize ?? 8;
    const chunks: string[] = [];
    for (let i = 0; i < answer.length; i += size) chunks.push(answer.slice(i, i + size));
    const user = { role: "user", content: [{ type: "text", text: userText }], timestamp: 0 };
    const final = assistantMessage([{ type: "text", text: answer }]);
    const actions: FakePiAction[] = [
      fake.emit({ type: "agent_start" }),
      fake.emit({ type: "turn_start" }),
      fake.emit({ type: "message_start", message: user }),
      fake.emit({ type: "message_end", message: user }),
      fake.emit({ type: "message_start", message: assistantMessage([]) }),
      update({ type: "text_start", contentIndex: 0 }),
    ];
    for (const chunk of chunks) {
      actions.push(update({ type: "text_delta", contentIndex: 0, delta: chunk }));
      if (options.delayMs) actions.push(fake.delay(options.delayMs));
    }
    actions.push(
      update({ type: "text_end", contentIndex: 0, content: answer }),
      fake.emit({ type: "message_end", message: final }),
      fake.emit({ type: "turn_end", message: final, toolResults: [] }),
      fake.emit({ type: "agent_end", messages: [user, final], willRetry: false }),
      fake.emit({ type: "agent_settled" }),
    );
    return actions;
  },

  /**
   * One tool call guarded by a dialog, then a final answer. Order as observed with a `tool_call` hook:
   * message_end[assistant] → tool_execution_start → extension_ui_request → (answer) → tool_execution_end
   * → message_start/end[toolResult] → turn_end → turn_start → … → agent_end → agent_settled.
   */
  toolWithDialog(options: {
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
    dialog: { id: string; method: string; [key: string]: unknown };
    resultText: string;
    answer: string;
  }): FakePiAction[] {
    const call = { type: "toolCall", id: options.toolCallId, name: options.toolName, arguments: options.args };
    const first = assistantMessage([call], "toolUse");
    const result = {
      role: "toolResult",
      toolCallId: options.toolCallId,
      toolName: options.toolName,
      content: [{ type: "text", text: options.resultText }],
      isError: false,
      timestamp: 0,
    };
    const final = assistantMessage([{ type: "text", text: options.answer }]);
    return [
      fake.emit({ type: "agent_start" }),
      fake.emit({ type: "turn_start" }),
      fake.emit({ type: "message_start", message: assistantMessage([]) }),
      update({ type: "toolcall_start", contentIndex: 0 }),
      update({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(options.args) }),
      update({ type: "toolcall_end", contentIndex: 0, toolCall: call }),
      fake.emit({ type: "message_end", message: first }),
      fake.emit({
        type: "tool_execution_start",
        toolCallId: options.toolCallId,
        toolName: options.toolName,
        args: options.args,
      }),
      fake.ui(options.dialog),
      fake.emit({
        type: "tool_execution_end",
        toolCallId: options.toolCallId,
        toolName: options.toolName,
        result: { content: result.content, details: undefined },
        isError: false,
      }),
      fake.emit({ type: "message_start", message: result }),
      fake.emit({ type: "message_end", message: result }),
      fake.emit({ type: "turn_end", message: first, toolResults: [result] }),
      fake.emit({ type: "turn_start" }),
      fake.emit({ type: "message_start", message: assistantMessage([]) }),
      update({ type: "text_start", contentIndex: 0 }),
      update({ type: "text_delta", contentIndex: 0, delta: options.answer }),
      update({ type: "text_end", contentIndex: 0, content: options.answer }),
      fake.emit({ type: "message_end", message: final }),
      fake.emit({ type: "turn_end", message: final, toolResults: [] }),
      fake.emit({ type: "agent_end", messages: [first, result, final], willRetry: false }),
      fake.emit({ type: "agent_settled" }),
    ];
  },
};

// ---------------------------------------------------------------------------------------------------
// Launchers
// ---------------------------------------------------------------------------------------------------

export interface FakePiCommand {
  /** Executable (the current Node binary). */
  command: string;
  /** Arguments up to and including the CLI script; append Pi's own arguments after these. */
  args: string[];
  /** Environment variables the fake needs (merge into the child's env). */
  env: Record<string, string>;
  /** Removes the temp script file. */
  cleanup(): void;
}

/** Writes the script to a temp file and returns how to launch the fake. */
export function fakePiCommand(script: FakePiScript = {}): FakePiCommand {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-fake-pi-"));
  const file = path.join(dir, "script.json");
  fs.writeFileSync(file, JSON.stringify(script));
  return {
    command: process.execPath,
    args: [FAKE_PI_CLI],
    env: { FAKE_PI_SCRIPT: file },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export interface SpawnedFakePi {
  child: ChildProcessWithoutNullStreams;
  /** Kills the child if still alive and removes the temp script file. */
  cleanup(): Promise<void>;
}

/** Spawns the fake as a real child process. */
export function spawnFakePi(script: FakePiScript = {}, extraArgs: string[] = ["--mode", "rpc"]): SpawnedFakePi {
  const launch = fakePiCommand(script);
  const child = spawn(launch.command, [...launch.args, ...extraArgs], { env: { ...process.env, ...launch.env } });
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  return {
    child,
    cleanup: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      launch.cleanup();
    },
  };
}

export interface InProcessFakePi {
  /** Write commands here (this is "Pi's stdin"). */
  stdin: PassThrough;
  /** Read records here (this is "Pi's stdout"). */
  stdout: PassThrough;
  stderr: PassThrough;
  /** Every parsed command received so far. */
  received: Array<Record<string, unknown>>;
  /** Resolves when the fake "exits". */
  exited: Promise<{ code: number | null; signal: string | null }>;
  kill(signal?: string): void;
}

/** Runs the fake on in-memory streams, without any child process. */
export function createInProcessFakePi(script: FakePiScript = {}): InProcessFakePi {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveExit: (value: { code: number | null; signal: string | null }) => void = () => {};
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    resolveExit = resolve;
  });
  const controller = runFakePi({
    input: stdin,
    output: stdout,
    errorOutput: stderr,
    script,
    exit: (code, signal) => {
      stdout.end();
      stderr.end();
      resolveExit({ code, signal });
    },
  });
  return { stdin, stdout, stderr, received: controller.received, exited, kill: (signal) => controller.kill(signal) };
}
