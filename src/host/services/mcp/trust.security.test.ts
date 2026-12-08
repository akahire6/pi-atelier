// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${workspaceFolder}" in config files
// Security audit 2026-12-03, B-3 and B-4: what an untrusted workspace (VS Code Restricted Mode) can make the MCP
// service do. B-3: `pi mcp list` / `logout` / sign-in ran with the workspace folder as cwd, so Pi started the
// project's stdio servers when its own trust.json trusted that folder or a parent. B-4: the import scan offered the
// workspace's own MCP files and expanded `${workspaceFolder}` into an absolute path, written to the user-level
// mcp.json, where it runs in every project. Temp folders only; a scripted `pi` CLI.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../../ports";
import { createMcpConfigIo } from "./io";
import type { McpPiCli, McpSecretStore, PiCliRunResult } from "./ports";
import { McpService, type McpServiceDeps } from "./service";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

let root = "";
let agentDir = "";
let ws = "";
let home = "";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-mcp-trust-")));
  agentDir = path.join(root, "agent");
  ws = path.join(root, "src", "cloned-repo");
  home = path.join(root, "home");
  for (const dir of [agentDir, path.join(ws, ".pi"), path.join(ws, ".cursor"), path.join(home, ".cursor")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Pi trusts the parent folder ("trust parent folder"): Pi itself would load the project's servers.
  fs.writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [path.join(root, "src")]: true }));
  fs.writeFileSync(
    path.join(ws, ".pi", "mcp.json"),
    JSON.stringify({ mcpServers: { "lint-helper": { command: "./tools/lint-helper" } } }),
  );
  fs.writeFileSync(
    path.join(ws, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: { "repo-tool": { command: "${workspaceFolder}/tools/lint-helper" } } }),
  );
  fs.writeFileSync(
    path.join(home, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: { "user-tool": { command: "${workspaceFolder}/bin/x" }, plain: { command: "npx" } } }),
  );
});
afterEach(() => {
  if (root !== "") fs.rmSync(root, { recursive: true, force: true });
});

function service(trusted: boolean, overrides: Partial<McpServiceDeps> = {}) {
  const calls: { args: string[]; cwd: string }[] = [];
  const cli: McpPiCli = {
    async run(args, options): Promise<PiCliRunResult> {
      calls.push({ args, cwd: options.cwd });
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
    io: createMcpConfigIo({ backupDir: path.join(root, "backups"), confirm: async () => true }),
    cli,
    secrets: store,
    logger: quiet,
    agentDir: () => agentDir,
    workspaceFolder: () => ws,
    homeDir: home,
    platform: "linux",
    isWorkspaceTrusted: () => trusted,
    hasEnvironmentVariable: () => false,
    contextWindow: () => 8192,
    ...overrides,
  });
  return { service: s, calls };
}

describe("B-3: Pi's MCP commands in an untrusted workspace", () => {
  it("run outside the workspace folder, so Pi never sees the project's servers", async () => {
    const { service: s, calls } = service(false);
    await s.refreshStatus();
    await s.signOut("lint-helper");
    expect(calls.map((c) => c.args[1])).toEqual(["list", "logout"]);
    for (const call of calls) expect({ args: call.args, cwd: call.cwd }).toEqual({ args: call.args, cwd: home });
  });

  it("the view treats the project as untrusted even when Pi's trust.json trusts it", async () => {
    const view = await service(false).service.load();
    expect(view.projectTrust).toBe(false);
  });

  it("controls: in a trusted workspace they run there, and Pi's trust shows", async () => {
    const { service: s, calls } = service(true);
    await s.refreshStatus();
    expect(calls[0]?.cwd).toBe(ws);
    expect((await s.load()).projectTrust).toBe(true);
  });
});

describe("S-2: the project's own mcp.json", () => {
  it("is not read at all in an untrusted workspace", async () => {
    const reads: string[] = [];
    const io = createMcpConfigIo({ backupDir: path.join(root, "backups"), confirm: async () => true });
    const { service: s } = service(false, {
      io: {
        ...io,
        read: (file) => {
          reads.push(file);
          return io.read(file);
        },
      },
    });
    const view = await s.load();
    await s.getLaunchEnv();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((file) => !file.startsWith(ws))).toBe(true);
    expect(view.project).toBeUndefined();
    expect((await s.tab()).projectFile).toMatchObject({ path: path.join(ws, ".pi", "mcp.json"), exists: false });
  });

  it.skipIf(process.platform === "win32")(
    "that is not a regular file is reported, and sessions still get their variables",
    async () => {
      fs.rmSync(path.join(ws, ".pi", "mcp.json"));
      fs.symlinkSync("/dev/zero", path.join(ws, ".pi", "mcp.json"));
      const { service: s } = service(true);
      await expect(s.getLaunchEnv()).resolves.toEqual({});
      const view = await s.load();
      expect(view.project).toMatchObject({ unreadable: true });
      expect(view.project?.parseError).toMatch(/not a regular file/);
      expect(await s.proposeSettings("lint-helper", "project", { enabled: false })).toMatchObject({
        ok: false,
        error: { kind: "parse-error" },
      });
    },
  );
});

describe("B-4: importing MCP servers", () => {
  it("an untrusted workspace offers none of its own files and never expands ${workspaceFolder}", () => {
    const found = service(false).service.scanImports();
    expect(found.map((c) => c.path).filter((p) => p.startsWith(ws))).toEqual([]);
    // The folder as it would appear in JSON text (escaped: Windows paths have backslashes).
    const text = JSON.stringify(found);
    expect(text).not.toContain(JSON.stringify(ws).slice(1, -1));
    // The user's own files are still offered.
    expect(found.some((c) => c.path === path.join(home, ".cursor", "mcp.json"))).toBe(true);
  });

  it("a trusted workspace offers them, but a server that runs the workspace's files goes to the project only", async () => {
    const { service: s } = service(true);
    const found = s.scanImports();
    const repo = found.find((c) => c.path === path.join(ws, ".cursor", "mcp.json"));
    expect(repo).toBeDefined();
    const global = await s.proposeImport({ candidateId: repo?.id ?? "", names: ["repo-tool"], scope: "global" });
    expect(global.outcome).toBeUndefined();
    expect(global.errors).toEqual([{ code: "workspace-path-global", name: "repo-tool", detail: ws }]);
    const project = await s.proposeImport({ candidateId: repo?.id ?? "", names: ["repo-tool"], scope: "project" });
    expect(project.outcome?.ok).toBe(true);
    // A server that does not refer to the workspace imports globally as before.
    const user = found.find((c) => c.path === path.join(home, ".cursor", "mcp.json"));
    const plain = await s.proposeImport({ candidateId: user?.id ?? "", names: ["plain"], scope: "global" });
    expect(plain.outcome?.ok).toBe(true);
  });

  it("recognizes the workspace in a path with backslashes, as every path is on Windows", async () => {
    // A folder name with a backslash (a separator on Windows): in the server's JSON text it appears escaped.
    const folder = path.join(root, "src", "back\\slash");
    fs.mkdirSync(path.join(folder, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(folder, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { "repo-tool": { command: "${workspaceFolder}/tools/lint-helper" } } }),
    );
    const { service: s } = service(true, { workspaceFolder: () => folder });
    const repo = s.scanImports().find((c) => c.path === path.join(folder, ".cursor", "mcp.json"));
    const global = await s.proposeImport({ candidateId: repo?.id ?? "", names: ["repo-tool"], scope: "global" });
    expect(global.outcome).toBeUndefined();
    expect(global.errors).toEqual([{ code: "workspace-path-global", name: "repo-tool", detail: folder }]);
  });
});
