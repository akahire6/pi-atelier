// Captures the user's login-shell environment (core.md 10.1, 10.2).
//
// VS Code started from the Dock, a desktop launcher or a remote server often has a minimal PATH. The tools
// that Pi's `bash` tool runs (and the `node` that Pi's own shebang needs) must see the same PATH as the
// user's terminal, so we ask the login shell once and merge what it prints into Pi's environment.
//
// Never throws: when the shell is missing, slow (5 s), or prints nothing usable, the result is `undefined`
// and Pi simply starts with the extension host's environment.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Logger } from "../ports";

export type EnvRecord = Record<string, string>;

export const SHELL_ENV_TIMEOUT_MS = 5_000;
/** Stop reading after this much output: an rc file that prints without end must not exhaust memory. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Variables that describe the capturing shell itself, not the user's environment. */
const SHELL_LOCAL_VARIABLES = new Set(["PWD", "OLDPWD", "SHLVL", "_", "VSCODE_RESOLVING_ENVIRONMENT"]);

export interface ShellEnvOptions {
  /** Defaults to `process.platform`. On Windows the capture is skipped. */
  platform?: NodeJS.Platform;
  /** Shell executable. Defaults to `$SHELL`, else `/bin/zsh` on macOS and `/bin/sh` elsewhere. */
  shell?: string;
  /** Environment the shell starts with. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  logger?: Logger;
}

/** Arguments for an interactive login shell running `command` (mirrors what VS Code does for its own lookup). */
export function loginShellArgs(shell: string, command: string): string[] {
  const name = path.basename(shell).toLowerCase();
  // csh and tcsh accept `-l` only as the sole flag; interactive is enough for them to read their rc files.
  if (name === "csh" || name === "tcsh") return ["-i", "-c", command];
  return ["-i", "-l", "-c", command];
}

/**
 * Parses the output of `echo MARK; env -0; echo MARK`. Anything an rc file printed before the first mark or
 * after the second is ignored. Returns `undefined` when the marks are missing or nothing was found.
 */
export function parseShellEnvOutput(output: string, mark: string): EnvRecord | undefined {
  const start = output.indexOf(mark);
  if (start === -1) return undefined;
  const bodyStart = start + mark.length;
  const end = output.indexOf(mark, bodyStart);
  if (end === -1) return undefined;
  const body = output.slice(bodyStart, end);
  const env: EnvRecord = {};
  let count = 0;
  for (const raw of body.split("\0")) {
    // The first entry starts after the newline that `echo` wrote; the last one is followed by nothing.
    const entry = raw.replace(/^\r?\n/, "");
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (SHELL_LOCAL_VARIABLES.has(key)) continue;
    env[key] = entry.slice(eq + 1);
    count++;
  }
  return count > 0 ? env : undefined;
}

function defaultShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const fromEnv = env.SHELL?.trim();
  if (fromEnv) return fromEnv;
  return platform === "darwin" ? "/bin/zsh" : "/bin/sh";
}

/**
 * Runs `$SHELL -ilc` and returns the environment it prints, or `undefined` (skipped on Windows, failure,
 * timeout). Never rejects.
 */
export function captureLoginShellEnv(options: ShellEnvOptions = {}): Promise<EnvRecord | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return Promise.resolve(undefined);
  const baseEnv = options.env ?? process.env;
  const shell = options.shell ?? defaultShell(platform, baseEnv);
  const timeoutMs = options.timeoutMs ?? SHELL_ENV_TIMEOUT_MS;
  const logger = options.logger;
  const mark = `__PIA_ENV_${randomBytes(8).toString("hex")}__`;
  // `/usr/bin/env -0` separates entries with NUL, so values that contain newlines survive.
  const command = `echo ${mark}; /usr/bin/env -0; echo ${mark}`;
  const started = Date.now();

  return new Promise<EnvRecord | undefined>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const finish = (env: EnvRecord | undefined, why?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (env) {
        logger?.debug(
          `Login shell environment from ${shell}: ${Object.keys(env).length} variables in ${Date.now() - started} ms`,
        );
      } else {
        logger?.warn(`Could not read the login shell environment from ${shell}: ${why ?? "no output"}`);
      }
      resolve(env);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, loginShellArgs(shell, command), {
        // `VSCODE_RESOLVING_ENVIRONMENT` lets rc files skip slow work, as they already do for VS Code itself.
        env: { ...baseEnv, VSCODE_RESOLVING_ENVIRONMENT: "1" },
        stdio: ["ignore", "pipe", "ignore"],
        // Own process group, so a timeout can kill whatever the rc files started as well.
        detached: true,
        windowsHide: true,
      });
    } catch (error) {
      finish(undefined, error instanceof Error ? error.message : String(error));
      return;
    }

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };

    timer = setTimeout(() => {
      killGroup();
      finish(undefined, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (bytes >= MAX_OUTPUT_BYTES) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes >= MAX_OUTPUT_BYTES) killGroup();
    });
    child.on("error", (error) => finish(undefined, error.message));
    child.on("close", (code, signal) => {
      const output = Buffer.concat(chunks).toString("utf8");
      const env = parseShellEnvOutput(output, mark);
      finish(env, env ? undefined : `exited with ${signal ?? `code ${code}`} without printing an environment`);
    });
  });
}

/** A lazily captured, cached login-shell environment. */
export interface ShellEnvCache {
  get(): Promise<EnvRecord | undefined>;
  invalidate(): void;
}

export function createShellEnvCache(load: () => Promise<EnvRecord | undefined>): ShellEnvCache {
  let cached: Promise<EnvRecord | undefined> | undefined;
  return {
    get() {
      cached ??= load().catch(() => undefined);
      return cached;
    },
    invalidate() {
      cached = undefined;
    },
  };
}
