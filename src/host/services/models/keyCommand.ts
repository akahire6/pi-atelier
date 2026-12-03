// Runs the `!command` of a models.json `apiKey` for a model check the user asked for, the way Pi 1.0.2 runs it
// on macOS and Linux (node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js): through
// the default shell (`/bin/sh -c`; `cmd.exe` on Windows, where Pi tries Git Bash first), stdin closed, stderr
// ignored, at most 10 s, stdout trimmed. Pi runs it in the chat's folder; this runs it in the home folder, so no
// file of the workspace takes part. The output is the key: it is returned and never logged.
// No `vscode` import.

import { spawn } from "node:child_process";
import os from "node:os";

export const KEY_COMMAND_TIMEOUT_MS = 10_000;
/** A key is short; more output than this is not one. */
const MAX_OUTPUT_BYTES = 64 * 1024;

export type KeyCommandFailure = "spawn" | "timeout" | "exit" | "too-large" | "empty";

export type KeyCommandResult = { ok: true; value: string } | { ok: false; failure: KeyCommandFailure; code?: number };

export interface KeyCommandOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  cwd?: string;
}

export function runKeyCommand(command: string, options: KeyCommandOptions): Promise<KeyCommandResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: KeyCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        shell: true,
        cwd: options.cwd ?? os.homedir(),
        env: options.env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish({ ok: false, failure: "spawn" });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, failure: "timeout" });
    }, options.timeoutMs ?? KEY_COMMAND_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish({ ok: false, failure: "too-large" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish({ ok: false, failure: "spawn" }));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(code === null ? { ok: false, failure: "exit" } : { ok: false, failure: "exit", code });
        return;
      }
      const value = Buffer.concat(chunks).toString("utf8").trim();
      finish(value === "" ? { ok: false, failure: "empty" } : { ok: true, value });
    });
  });
}
