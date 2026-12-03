// Implements the MCP ports on top of the shared modules: src/host/services/config (reading, minimal edits,
// backups, temp + rename) and src/host/services/piCli.ts (`pi` subcommands). No `vscode` import: the consent
// dialog is passed in.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { type ApplyResult, CONFIG_FILE_FORMAT, type ConfigProposal } from "@shared/proposals";
import { applyJsonEdits, applyProposal, readConfigFile, sha256 } from "../config";
import { type PiCliCommand, runPi } from "../piCli";
import type { McpConfigIo, McpPiCli, PiCliRunOptions, PiCliRunResult } from "./ports";

export interface McpIoOptions {
  /** `<extension global storage>/config-backups`. */
  backupDir: string;
  /**
   * The consent step. Either `review` (the shared consent adapter: shows the diff, asks Save / Cancel and
   * writes on Save) or `confirm` (only asks; we write with `applyProposal`).
   */
  review?: (proposal: ConfigProposal) => Promise<ApplyResult>;
  confirm?: (proposal: ConfigProposal) => Promise<boolean>;
  /** Writes after consent obtained elsewhere (the shared adapter's `applyConsented`, which also logs). */
  applyConsented?: (proposal: ConfigProposal) => Promise<ApplyResult>;
}

export function createMcpConfigIo(options: McpIoOptions): McpConfigIo {
  return {
    applyConsented: (proposal) =>
      options.applyConsented
        ? options.applyConsented(proposal)
        : applyProposal(proposal, { backupDir: options.backupDir }),
    read: (path) => readConfigFile(path),
    // Both mcp.json files are strict JSON for Pi (`JSON.parse`).
    edit: (text, path, value) => applyJsonEdits(text, [{ path, value }], CONFIG_FILE_FORMAT["mcp.json"]),
    async applyWithConsent(proposal) {
      if (options.review) return options.review(proposal);
      const accepted = options.confirm ? await options.confirm(proposal) : false;
      if (!accepted) return { ok: false, proposalId: proposal.id, reason: "declined" };
      return applyProposal(proposal, { backupDir: options.backupDir });
    },
    async revert(proposal) {
      const current = await readConfigFile(proposal.target.path).catch(() => undefined);
      if (!current || current.hash !== sha256(proposal.after)) return false;
      if (!proposal.target.exists) {
        try {
          await fs.rm(proposal.target.path, { force: true });
          return true;
        } catch {
          return false;
        }
      }
      const rollback: ConfigProposal = {
        ...proposal,
        id: `${proposal.id}-rollback`,
        baseHash: current.hash,
        before: proposal.after,
        after: proposal.before,
        createdAt: Date.now(),
      };
      const result = await applyProposal(rollback, { backupDir: options.backupDir });
      return result.ok;
    },
  };
}

/** How to start Pi and with which environment (login shell + `piAtelier.pi.env`, as for sessions). */
export interface PiCliEnvironment {
  cli: PiCliCommand;
  /** Complete environment of the child. */
  env: NodeJS.ProcessEnv;
}

/** Most characters of output kept per stream of a `pi` command (the end, where errors are). */
export const MAX_OUTPUT_CHARS = 1024 * 1024;

function keepTail(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? text.slice(text.length - MAX_OUTPUT_CHARS) : text;
}

/**
 * `McpPiCli` over `runPi`. Line streaming (`onLine`, needed to catch the sign-in URL while `pi mcp login`
 * waits) is not offered by piCli.ts, so that case uses `spawnWithLines` below.
 */
export function createMcpPiCli(resolve: () => Promise<PiCliEnvironment | undefined>): McpPiCli {
  return {
    async run(args, options) {
      const target = await resolve().catch(() => undefined);
      if (!target) return { code: null, stdout: "", stderr: "", timedOut: false, spawnError: "pi-not-found" };
      // Own property only: an `env` inherited from a polluted Object.prototype must never reach Pi (audit B-6).
      const extra = Object.hasOwn(options, "env") ? options.env : undefined;
      const env = { ...target.env, ...(extra ?? {}) };
      if (options.onLine) return spawnWithLines(target.cli, args, { ...options, env });
      const result = await runPi(target.cli, args, {
        cwd: options.cwd,
        env,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const out: PiCliRunResult = {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      };
      if (result.error !== undefined) out.spawnError = result.error;
      return out;
    },
  };
}

/** Like `runPi`, but reports output line by line as it arrives. Never rejects. */
export function spawnWithLines(
  cli: PiCliCommand,
  args: string[],
  options: Omit<PiCliRunOptions, "env"> & { env: NodeJS.ProcessEnv },
): Promise<PiCliRunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const pending = { stdout: "", stderr: "" };
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      for (const stream of ["stdout", "stderr"] as const) {
        if (pending[stream]) options.onLine?.(pending[stream], stream);
      }
      const result: PiCliRunResult = { code, stdout, stderr, timedOut };
      if (spawnError !== undefined) result.spawnError = spawnError;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cli.command, [...(cli.prefixArgs ?? []), ...args], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      finish(null, error instanceof Error ? error.message : String(error));
      return;
    }
    function kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs ?? 30_000);
    // A process that prints without end must not fill the extension host's memory: each stream keeps its last
    // MAX_OUTPUT_CHARS, and one unfinished line at most that much (security audit 2026-12-03, B-15).
    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stream === "stdout") stdout = keepTail(stdout + text);
      else stderr = keepTail(stderr + text);
      const lines = (pending[stream] + text).split(/\r?\n/);
      pending[stream] = keepTail(lines.pop() ?? "");
      for (const line of lines) options.onLine?.(line.length > MAX_OUTPUT_CHARS ? keepTail(line) : line, stream);
    };
    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));
    child.stdin?.on("error", () => undefined);
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (code) => finish(code));
    if (options.signal) {
      if (options.signal.aborted) kill();
      else options.signal.addEventListener("abort", kill, { once: true });
    }
    child.stdin?.end();
  });
}
