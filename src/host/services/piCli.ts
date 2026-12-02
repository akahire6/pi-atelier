// One-shot `pi` subcommands for the services: version, models validation, MCP status and sign-in.
//
// Public API (every function resolves; nothing throws on a non-zero exit code, a timeout or a spawn error)
//   runPi(cli, args, options?)              → PiCliResult { code, signal, stdout, stderr, timedOut, error? }
//   piVersion(cli, options?)                → { result, version? }                `pi --version`
//   piListModels(cli, options?)             → { result, models, loadError? }       `pi --list-models [search]`
//   piMcpListJson(cli, options?)            → { result, json? }                    `pi mcp list --json`
//   piMcpLogin(cli, server, options?)       → PiCliResult                          `pi mcp login <server> --timeout N`
//   parseListModels(stdout) / parseListModelsLoadError(stderr)
//
// `cli` is how to start Pi: `{ command, prefixArgs? }`. Script installs run as `node <cli.js>`; use
// `resolveCommand()` from src/host/pi/locator.ts to turn a located binary into this shape.
// `options.env` is the COMPLETE child environment (it replaces `process.env`). Tests and validation runs set
// `PI_CODING_AGENT_DIR` there. Nothing is ever run through a shell.
// No `vscode` import.

import { spawn } from "node:child_process";

export interface PiCliCommand {
  /** Executable: the `pi` binary, or a Node binary when `prefixArgs` names Pi's CLI script. */
  command: string;
  /** Arguments that go before Pi's own (for example `["/…/pi-coding-agent/dist/cli.js"]`). */
  prefixArgs?: readonly string[];
}

export interface PiCliRunOptions {
  /** Complete environment of the child. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Kill the process after this long (SIGTERM, then SIGKILL after 2 s). */
  timeoutMs?: number;
  /** Written to stdin, which is then closed. Default: stdin is closed at once. */
  input?: string;
  /** Aborting kills the process like a timeout (the result has `timedOut: false`, `aborted: true`). */
  signal?: AbortSignal;
  /** Output beyond this many bytes per stream is dropped (`truncated: true`). Default 4 MiB. */
  maxOutputBytes?: number;
}

export interface PiCliResult {
  /** Exit code; null when the process was killed or never started. */
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** Killed because `timeoutMs` elapsed. */
  timedOut: boolean;
  /** Killed because `signal` was aborted. */
  aborted: boolean;
  /** The process could not be started (ENOENT, EACCES…). */
  error?: string;
  /** Some output was dropped because of `maxOutputBytes`. */
  truncated?: boolean;
}

export const PI_CLI_DEFAULT_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2_000;
const DEFAULT_MAX_OUTPUT = 4 * 1024 * 1024;

/** Runs `pi <args>` and collects its output. Never rejects. */
export function runPi(cli: PiCliCommand, args: readonly string[], options: PiCliRunOptions = {}): Promise<PiCliResult> {
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  return new Promise<PiCliResult>((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (partial: Pick<PiCliResult, "code" | "signal"> & { error?: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const result: PiCliResult = {
        code: partial.code,
        signal: partial.signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        aborted,
      };
      if (partial.error !== undefined) result.error = partial.error;
      if (truncated) result.truncated = true;
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cli.command, [...(cli.prefixArgs ?? []), ...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ code: null, signal: null, error: error instanceof Error ? error.message : String(error) });
      return;
    }

    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };
    function onAbort() {
      aborted = true;
      kill();
    }

    const collect = (chunks: Buffer[], which: "out" | "err") => (chunk: Buffer) => {
      const used = which === "out" ? outBytes : errBytes;
      const room = maxBytes - used;
      if (room <= 0) {
        truncated = true;
        return;
      }
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (piece.length < chunk.length) truncated = true;
      chunks.push(piece);
      if (which === "out") outBytes += piece.length;
      else errBytes += piece.length;
    };
    child.stdout?.on("data", collect(out, "out"));
    child.stderr?.on("data", collect(err, "err"));
    child.stdin?.on("error", () => {
      // EPIPE when Pi exits before reading its input.
    });
    child.on("error", (error) => finish({ code: null, signal: null, error: error.message }));
    child.on("close", (code, signal) => finish({ code, signal }));

    const timeoutMs = options.timeoutMs ?? PI_CLI_DEFAULT_TIMEOUT_MS;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
    }
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdin?.end(options.input ?? "");
  });
}

/** True when the command ran and exited with code 0. */
export function succeeded(result: PiCliResult): boolean {
  return result.code === 0 && !result.timedOut && !result.aborted && result.error === undefined;
}

// ---------------------------------------------------------------------------------------------------------
// pi --version
// ---------------------------------------------------------------------------------------------------------

export async function piVersion(
  cli: PiCliCommand,
  options: PiCliRunOptions = {},
): Promise<{ result: PiCliResult; version?: string }> {
  const result = await runPi(cli, ["--version"], { timeoutMs: 15_000, ...options });
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(result.stdout);
  return match && succeeded(result) ? { result, version: match[1] } : { result };
}

// ---------------------------------------------------------------------------------------------------------
// pi --list-models
// ---------------------------------------------------------------------------------------------------------

export interface PiListedModel {
  provider: string;
  model: string;
  /** As printed, e.g. `32.8K`. */
  context: string;
  /** As printed, e.g. `8.2K`. */
  maxOut: string;
  thinking: boolean;
  images: boolean;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches ANSI escape sequences on purpose.
const ANSI = /\u001b\[[0-9;]*m/g;

const LIST_COLUMNS = ["provider", "model", "context", "max-out", "thinking", "images"] as const;

/**
 * Parses the table printed by `pi --list-models` (cli/list-models.js): a header line, then one padded row
 * per model. Column starts are taken from the header, so ids containing spaces still parse.
 */
export function parseListModels(stdout: string): PiListedModel[] {
  const lines = stdout.replace(ANSI, "").split(/\r?\n/);
  const headerIndex = lines.findIndex((line) =>
    /^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/.test(line),
  );
  if (headerIndex < 0) return [];
  const header = lines[headerIndex] as string;
  const starts: number[] = [];
  let from = 0;
  for (const column of LIST_COLUMNS) {
    const at = header.indexOf(column, from);
    starts.push(at);
    from = at + column.length;
  }
  const models: PiListedModel[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (line.trim() === "") continue;
    const cell = (i: number) => line.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : undefined).trim();
    const provider = cell(0);
    const model = cell(1);
    if (!provider || !model) continue;
    models.push({
      provider,
      model,
      context: cell(2),
      maxOut: cell(3),
      thinking: cell(4) === "yes",
      images: cell(5) === "yes",
    });
  }
  return models;
}

/**
 * Markers that introduce the models.json error on stderr: "Warning: errors loading models.json:\n…" up to
 * Pi 1.6, and the diagnostic "Warning: models.json error: …" from Pi 1.7.0 on.
 */
const MODELS_JSON_ERROR_MARKERS = ["errors loading models.json:", "models.json error:"] as const;

/** The models.json error Pi reports on stderr, if any. */
export function parseListModelsLoadError(stderr: string): string | undefined {
  const text = stderr.replace(ANSI, "");
  for (const marker of MODELS_JSON_ERROR_MARKERS) {
    const at = text.indexOf(marker);
    if (at < 0) continue;
    const rest = text.slice(at + marker.length);
    // Pi 1.7.0 prints further diagnostics after it (for example "Warning: No models available…"): stop there.
    const next = /\n(?:Warning|Error): /.exec(rest);
    return (next ? rest.slice(0, next.index) : rest).trim() || "unknown error";
  }
  return undefined;
}

/**
 * `pi --list-models`. Pi exits with 0 even when models.json is broken (checked on 1.0.2 and 1.7.0): it prints a
 * warning on stderr and lists only the built-in providers. `loadError` carries that warning.
 */
export async function piListModels(
  cli: PiCliCommand,
  options: PiCliRunOptions & { search?: string } = {},
): Promise<{ result: PiCliResult; models: PiListedModel[]; loadError?: string }> {
  const { search, ...run } = options;
  const args = search ? ["--list-models", search] : ["--list-models"];
  const result = await runPi(cli, args, { timeoutMs: 30_000, ...run });
  const models = parseListModels(result.stdout);
  const loadError = parseListModelsLoadError(result.stderr);
  return loadError === undefined ? { result, models } : { result, models, loadError };
}

// ---------------------------------------------------------------------------------------------------------
// pi mcp …
// ---------------------------------------------------------------------------------------------------------

/**
 * `pi mcp list --json`. It connects to every enabled server, so it can take a while. `json` is the parsed
 * stdout when it is JSON (pass it to `parseMcpListJson` from @shared/mcp); undefined otherwise.
 */
export async function piMcpListJson(
  cli: PiCliCommand,
  options: PiCliRunOptions = {},
): Promise<{ result: PiCliResult; json?: unknown }> {
  const result = await runPi(cli, ["mcp", "list", "--json"], { timeoutMs: 60_000, ...options });
  const text = result.stdout.trim();
  if (!text) return { result };
  try {
    return { result, json: JSON.parse(text) as unknown };
  } catch {
    // Some versions print a line before the JSON; take the outermost object.
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return { result, json: JSON.parse(text.slice(start, end + 1)) as unknown };
      } catch {
        // fall through
      }
    }
    return { result };
  }
}

export const MCP_LOGIN_DEFAULT_TIMEOUT_SECONDS = 300;

/**
 * `pi mcp login <server> --timeout <seconds>`: opens the browser and waits for the OAuth callback.
 * The process is killed 15 s after Pi's own timeout.
 */
export function piMcpLogin(
  cli: PiCliCommand,
  server: string,
  options: PiCliRunOptions & { timeoutSeconds?: number } = {},
): Promise<PiCliResult> {
  const { timeoutSeconds, ...run } = options;
  // A name that looks like a flag would be read as one.
  if (server === "" || server.startsWith("-")) {
    return Promise.resolve({
      code: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: false,
      error: `invalid MCP server name: ${JSON.stringify(server)}`,
    });
  }
  const seconds =
    timeoutSeconds !== undefined && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? Math.ceil(timeoutSeconds)
      : MCP_LOGIN_DEFAULT_TIMEOUT_SECONDS;
  return runPi(cli, ["mcp", "login", server, "--timeout", String(seconds)], {
    timeoutMs: seconds * 1000 + 15_000,
    ...run,
  });
}
