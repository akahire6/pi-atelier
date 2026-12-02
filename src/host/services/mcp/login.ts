// OAuth sign-in to an MCP server (services.md §6.6). Pi does the OAuth work and stores tokens in
// `<agentDir>/mcp-auth.json`, which we never touch.
//
//   - A session is running: send `/mcp login <name>` through it. In RPC mode Pi reports the authorization URL
//     with a `notify` and asks for the pasted redirect URL with an `input` dialog, which the chat shows. The
//     integrator supplies `sendSlashCommand` (an RPC `prompt` on that session).
//   - No session: run `pi mcp login <name> --timeout 300`. Pi prints the URL and opens the browser itself;
//     in a remote window (Remote-SSH, …) its browser call goes nowhere, so we open the URL on the client.

import type { McpPiCli, PiCliRunResult } from "./ports";

export const MCP_LOGIN_TIMEOUT_SECONDS = 300;

export type McpSignInOutcome =
  | { via: "session" }
  | { via: "cli"; ok: boolean; alreadySignedIn: boolean; url?: string; message: string; result: PiCliRunResult };

export interface McpSignInOptions {
  /** The server name (validated against Pi's name pattern by the caller). */
  name: string;
  cwd: string;
  env?: Record<string, string>;
  /** Present when a session is running: sends a slash command through it. */
  sendSlashCommand?: (command: string) => Promise<void>;
  /** True in a remote window: the authorization URL must be opened on the client side. */
  remote: boolean;
  openExternal: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}

const URL_PATTERN = /https?:\/\/\S+/;

/** The authorization URL from `pi mcp login` output ("Sign in to MCP server "x" in your browser:\n<url>"). */
export function extractAuthorizationUrl(line: string): string | undefined {
  const match = URL_PATTERN.exec(line.trim());
  return match ? match[0] : undefined;
}

export function slashLoginCommand(name: string): string {
  return `/mcp login ${name}`;
}

export async function signInMcpServer(cli: McpPiCli, options: McpSignInOptions): Promise<McpSignInOutcome> {
  if (options.sendSlashCommand) {
    await options.sendSlashCommand(slashLoginCommand(options.name));
    return { via: "session" };
  }
  let url: string | undefined;
  let expectUrl = false;
  const result = await cli.run(["mcp", "login", options.name, "--timeout", String(MCP_LOGIN_TIMEOUT_SECONDS)], {
    cwd: options.cwd,
    ...(options.env ? { env: options.env } : {}),
    // Pi's own timeout plus room to connect before and after.
    timeoutMs: (MCP_LOGIN_TIMEOUT_SECONDS + 60) * 1000,
    ...(options.signal ? { signal: options.signal } : {}),
    onLine: (line, stream) => {
      if (stream !== "stdout" || url !== undefined) return;
      if (/in your browser:\s*$/.test(line)) {
        expectUrl = true;
        const sameLine = extractAuthorizationUrl(line.replace(/^.*in your browser:/, ""));
        if (!sameLine) return;
      }
      const found = expectUrl ? extractAuthorizationUrl(line) : undefined;
      if (found) {
        url = found;
        if (options.remote) void options.openExternal(found);
      }
    },
  });
  const ok = result.spawnError === undefined && !result.timedOut && result.code === 0;
  const alreadySignedIn = /Already signed in/.test(result.stdout);
  const message = (ok ? result.stdout : result.stderr || result.stdout || result.spawnError || "").trim();
  return { via: "cli", ok, alreadySignedIn, ...(url ? { url } : {}), message, result };
}
