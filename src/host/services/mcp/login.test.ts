import { describe, expect, it, vi } from "vitest";
import { extractAuthorizationUrl, signInMcpServer } from "./login";
import type { McpPiCli, PiCliRunOptions } from "./ports";

const URL = "https://auth.example.com/authorize?client_id=pi&state=abc";

function fakeCli(lines: string[], code = 0): McpPiCli & { calls: { args: string[]; options: PiCliRunOptions }[] } {
  const calls: { args: string[]; options: PiCliRunOptions }[] = [];
  return {
    calls,
    async run(args, options) {
      calls.push({ args, options });
      for (const line of lines) options.onLine?.(line, "stdout");
      return { code, stdout: lines.join("\n"), stderr: code === 0 ? "" : "Sign-in failed", timedOut: false };
    },
  };
}

describe("signInMcpServer", () => {
  it("goes through the running session when there is one", async () => {
    const cli = fakeCli([]);
    const send = vi.fn(async () => {});
    const outcome = await signInMcpServer(cli, {
      name: "sentry",
      cwd: "/w",
      remote: false,
      openExternal: vi.fn(),
      sendSlashCommand: send,
    });
    expect(outcome).toEqual({ via: "session" });
    expect(send).toHaveBeenCalledWith("/mcp login sentry");
    expect(cli.calls).toHaveLength(0);
  });

  it("runs `pi mcp login <name> --timeout 300` and lets Pi open the browser locally", async () => {
    const cli = fakeCli([
      'Sign in to MCP server "sentry" in your browser:',
      URL,
      'Signed in to MCP server "sentry" (3 tools).',
    ]);
    const open = vi.fn(async () => true);
    const outcome = await signInMcpServer(cli, {
      name: "sentry",
      cwd: "/w",
      env: { A: "1" },
      remote: false,
      openExternal: open,
    });
    expect(cli.calls[0]?.args).toEqual(["mcp", "login", "sentry", "--timeout", "300"]);
    expect(cli.calls[0]?.options).toMatchObject({ cwd: "/w", env: { A: "1" } });
    expect(outcome).toMatchObject({ via: "cli", ok: true, alreadySignedIn: false, url: URL });
    expect(open).not.toHaveBeenCalled();
  });

  it("opens the URL on the client in a remote window", async () => {
    const cli = fakeCli(['Sign in to MCP server "sentry" in your browser:', URL], 1);
    const open = vi.fn(async () => true);
    const outcome = await signInMcpServer(cli, { name: "sentry", cwd: "/w", remote: true, openExternal: open });
    expect(open).toHaveBeenCalledWith(URL);
    expect(outcome).toMatchObject({ via: "cli", ok: false, message: "Sign-in failed" });
  });

  it("recognizes an existing sign-in and ignores unrelated URLs", async () => {
    const cli = fakeCli(['Already signed in to MCP server "sentry" (3 tools).']);
    expect(
      await signInMcpServer(cli, { name: "sentry", cwd: "/w", remote: true, openExternal: vi.fn() }),
    ).toMatchObject({
      ok: true,
      alreadySignedIn: true,
    });
    const other = fakeCli(["see https://docs.example.com for help"]);
    const open = vi.fn();
    await signInMcpServer(other, { name: "x", cwd: "/w", remote: true, openExternal: open });
    expect(open).not.toHaveBeenCalled();
    expect(extractAuthorizationUrl(`  ${URL}  `)).toBe(URL);
  });
});
