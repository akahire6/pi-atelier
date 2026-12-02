// Server status from `pi mcp list --json` (services.md §6.3). The command connects to every enabled server,
// so it runs only when the user asks and after an edit, never on a timer. It exits 1 when a configuration
// error exists or an enabled server did not connect; stdout is parsed regardless of the exit code.

import { type McpListJson, type McpListServer, parseMcpListJson } from "@shared/mcp";
import type { McpPiCli, PiCliRunResult } from "./ports";

/** `pi mcp list` waits for every server (each has its own timeout); give it room, but not forever. */
export const MCP_LIST_TIMEOUT_MS = 120_000;

export type McpStatusFailure =
  /** `pi` could not be started. */
  | "spawn"
  | "timeout"
  /** stdout was not the expected JSON. */
  | "unparsable";

export type McpStatusResult =
  | { ok: true; list: McpListJson; exitCode: number | null; checkedAt: number }
  | { ok: false; failure: McpStatusFailure; detail: string; checkedAt: number };

function tail(text: string, lines = 20): string {
  return text.trim().split(/\r?\n/).slice(-lines).join("\n");
}

/** Interprets the result of `pi mcp list --json`. */
export function interpretMcpList(result: PiCliRunResult, now: number): McpStatusResult {
  if (result.spawnError !== undefined)
    return { ok: false, failure: "spawn", detail: result.spawnError, checkedAt: now };
  if (result.timedOut) return { ok: false, failure: "timeout", detail: tail(result.stderr), checkedAt: now };
  const list = parseMcpListJson(result.stdout);
  if (!list) {
    return { ok: false, failure: "unparsable", detail: tail(result.stderr || result.stdout), checkedAt: now };
  }
  return { ok: true, list, exitCode: result.code, checkedAt: now };
}

export async function runMcpList(
  cli: McpPiCli,
  options: { cwd: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
  now: () => number = Date.now,
): Promise<McpStatusResult> {
  const result = await cli.run(["mcp", "list", "--json"], {
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    timeoutMs: options.timeoutMs ?? MCP_LIST_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return interpretMcpList(result, now());
}

export function findListServer(status: McpStatusResult | undefined, name: string): McpListServer | undefined {
  return status?.ok ? status.list.servers.find((server) => server.name === name) : undefined;
}

/**
 * Whether a write should be offered for rollback: Pi reports configuration errors that mention the written
 * file, or a server we just wrote is invalid. Connection failures of other servers are not the write's fault.
 */
export function errorsCausedByWrite(status: McpStatusResult, writtenPath: string, names: string[]): string[] {
  if (!status.ok) return [];
  const out = status.list.errors.filter(
    (error) => error.includes(writtenPath) || names.some((name) => error.includes(`"${name}"`)),
  );
  return out;
}
