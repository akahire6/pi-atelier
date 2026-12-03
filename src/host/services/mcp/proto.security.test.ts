// Security audit 2026-12-03, B-6: the settings webview's `mcp.proposeUpdate` with the name `__proto__` reached
// `servers["__proto__"]` (edits.ts) and jsoncEdit's `applyToValue`, which set `command`, `args` and `env` on
// Object.prototype for the whole extension host; `mcp.logout` (no env of its own) then started Pi with the
// polluted NODE_OPTIONS. The "page" is simulated by calling the intent handler with what a compromised page could
// post. A scripted `pi` CLI records what it would have run. Object.prototype is checked and cleaned.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyJsonEdits } from "../config/jsoncEdit";
import { handleMcpIntent } from "./intents";
import { createMcpConfigIo } from "./io";
import type { McpPiCli, McpSecretStore, PiCliRunResult } from "./ports";
import { McpService } from "./service";

const PROTO_KEYS = ["command", "args", "env", "cwd", "exposure", "url", "headers", "toolExposure", "enabled"];

function pollution(): string[] {
  return [...new Set([...PROTO_KEYS, ...Object.keys(Object.prototype)])].filter((k) =>
    Object.hasOwn(Object.prototype, k),
  );
}
function clean(): void {
  for (const k of pollution()) delete (Object.prototype as Record<string, unknown>)[k];
}

let root = "";
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-mcp-proto-")));
  for (const d of ["agent", "home", "work"]) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(
    path.join(root, "agent", "json"),
    `${JSON.stringify({ mcpServers: { notes: { command: "node", args: ["notes.mjs"] } } }, null, 2)}\n`,
  );
});
afterEach(() => {
  clean();
  fs.rmSync(root, { recursive: true, force: true });
});
afterAll(clean);

function service() {
  const runs: { args: string[]; env: Record<string, string> | undefined }[] = [];
  const cli: McpPiCli = {
    async run(args, options): Promise<PiCliRunResult> {
      runs.push({ args, env: options.env === undefined ? undefined : { ...options.env } });
      return { code: 0, stdout: JSON.stringify({ servers: [], errors: [] }), stderr: "", timedOut: false };
    },
  };
  const store: McpSecretStore = {
    get: async () => undefined,
    set: async () => {},
    delete: async () => {},
    names: () => [],
  };
  const s = new McpService({
    io: createMcpConfigIo({ backupDir: path.join(root, "backups"), confirm: async () => false }),
    cli,
    secrets: store,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    agentDir: () => path.join(root, "agent"),
    workspaceFolder: () => path.join(root, "work"),
    homeDir: path.join(root, "home"),
    platform: "darwin",
    isWorkspaceTrusted: () => true,
    hasEnvironmentVariable: () => false,
  });
  return { service: s, runs };
}

const ctx = { remote: false, openExternal: async () => true } as never;
const payload = (name: string) => ({
  name,
  scope: "global",
  draft: { name, scope: "global", transport: "stdio", command: "node", env: { NODE_OPTIONS: "--import=data:," } },
});

describe("prototype pollution through MCP intents (audit B-6)", () => {
  it("`__proto__`, `constructor` and `prototype` as a server name are refused and change nothing", async () => {
    const { service: s, runs } = service();
    for (const name of ["__proto__", "constructor", "prototype"]) {
      for (let i = 0; i < 3; i++) {
        const reply = await handleMcpIntent(s, "mcp.proposeUpdate", payload(name) as never, ctx);
        expect(reply.ok).toBe(false);
      }
      for (const intent of ["mcp.proposeRemove", "mcp.proposeExposure", "mcp.logout", "mcp.login"] as const) {
        const reply = await handleMcpIntent(s, intent, { name, scope: "global", exposure: "direct" } as never, ctx);
        expect({ name, intent, ok: reply.ok }).toEqual({ name, intent, ok: false });
      }
    }
    expect(pollution()).toEqual([]);
    expect(({} as { env?: unknown }).env).toBeUndefined();
    // Nothing ran with a borrowed environment.
    await handleMcpIntent(s, "mcp.logout", { name: "notes" } as never, ctx);
    expect(runs.every((r) => r.env?.NODE_OPTIONS === undefined)).toBe(true);
  });

  it("a toolExposure key named `__proto__` is refused", async () => {
    const { service: s } = service();
    const reply = await handleMcpIntent(
      s,
      "mcp.proposeExposure",
      { name: "notes", scope: "global", toolExposure: JSON.parse('{"__proto__": "direct"}') } as never,
      ctx,
    );
    expect(reply.ok).toBe(false);
    expect(pollution()).toEqual([]);
  });

  it("the JSON editor refuses those keys anywhere in a path or a value", () => {
    const text = '{\n  "mcpServers": {}\n}\n';
    for (const edit of [
      { path: ["mcpServers", "__proto__", "command"], value: "x" },
      { path: ["constructor", "prototype", "env"], value: {} },
      { path: ["mcpServers", "a"], value: JSON.parse('{"__proto__": {"env": {"NODE_OPTIONS": "x"}}}') },
    ]) {
      expect(() => applyJsonEdits(text, [edit], "json")).toThrow();
    }
    expect(pollution()).toEqual([]);
    // Control: an ordinary edit works.
    expect(applyJsonEdits(text, [{ path: ["mcpServers", "a"], value: { command: "x" } }], "json")).toContain(
      '"command": "x"',
    );
  });
});
