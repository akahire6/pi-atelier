// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" references in config files
// McpService with the real shared config I/O in a temp agent dir, an auto-approving (or declining) consent
// fake and a scripted `pi` CLI. Never the real ~/.pi/agent or the real home.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigProposal } from "@shared/proposals";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../../ports";
import { handleMcpIntent } from "./intents";
import { createMcpConfigIo } from "./io";
import type { McpPiCli, McpSecretStore, PiCliRunResult } from "./ports";
import { McpService, type McpServiceDeps } from "./service";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

let root: string;
let agentDir: string;
let ws: string;
let home: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-mcp-service-")));
  agentDir = path.join(root, "agent");
  ws = path.join(root, "work");
  home = path.join(root, "home");
  for (const dir of [agentDir, ws, home]) fs.mkdirSync(dir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

interface Harness {
  service: McpService;
  consented: ConfigProposal[];
  cliCalls: { args: string[]; env?: Record<string, string> }[];
  secrets: Map<string, string>;
  setList(list: unknown): void;
  setDecision(answer: boolean): void;
}

function harness(overrides: Partial<McpServiceDeps> = {}): Harness {
  const consented: ConfigProposal[] = [];
  const cliCalls: { args: string[]; env?: Record<string, string> }[] = [];
  const secrets = new Map<string, string>();
  let decision = true;
  let list: unknown = { servers: [], errors: [] };
  const io = createMcpConfigIo({
    backupDir: path.join(root, "backups"),
    confirm: async (proposal) => {
      consented.push(proposal);
      return decision;
    },
  });
  const cli: McpPiCli = {
    async run(args, options): Promise<PiCliRunResult> {
      cliCalls.push({ args, ...(options.env ? { env: options.env } : {}) });
      return { code: 1, stdout: JSON.stringify(list), stderr: "", timedOut: false };
    },
  };
  const store: McpSecretStore = {
    get: async (name) => secrets.get(name),
    set: async (name, value) => void secrets.set(name, value),
    delete: async (name) => void secrets.delete(name),
    names: () => [...secrets.keys()],
  };
  let n = 0;
  const service = new McpService({
    io,
    cli,
    secrets: store,
    logger: quiet,
    agentDir: () => agentDir,
    workspaceFolder: () => ws,
    homeDir: home,
    platform: "linux",
    isWorkspaceTrusted: () => true,
    hasEnvironmentVariable: () => false,
    contextWindow: () => 8192,
    newId: () => `p${++n}`,
    ...overrides,
  });
  return {
    service,
    consented,
    cliCalls,
    secrets,
    setList: (value) => {
      list = value;
    },
    setDecision: (answer) => {
      decision = answer;
    },
  };
}

const userFile = () => path.join(agentDir, "mcp.json");
const readUser = () => JSON.parse(fs.readFileSync(userFile(), "utf8"));
const connected = (name: string, tools: string[], extra: Record<string, unknown> = {}) => ({
  name,
  scope: "global",
  source: userFile(),
  enabled: true,
  exposure: "hidden",
  transport: "x",
  state: "connected",
  tools,
  ...extra,
});

describe("adding a server", () => {
  it("writes after consent, verifies with pi mcp list, recommends an exposure and tells sessions to reload", async () => {
    const h = harness();
    const writes: string[] = [];
    h.service.onDidWrite((event) => writes.push(`${event.proposal.kind}:${event.followUp.join(",")}`));
    const outcome = await h.service.proposeAdd({
      name: "notes",
      scope: "global",
      transport: "stdio",
      command: "node",
      args: ["fake.mjs"],
    });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    expect(fs.existsSync(userFile())).toBe(false);

    h.setList({ servers: [connected("notes", ["lookup_note", "save_note"])], errors: [] });
    const applied = await h.service.apply(outcome.proposal);
    expect(applied.result.ok).toBe(true);
    expect(h.consented).toHaveLength(1);
    expect(readUser()).toEqual({ mcpServers: { notes: { command: "node", args: ["fake.mjs"], exposure: "hidden" } } });
    expect(h.cliCalls.map((c) => c.args.join(" "))).toEqual(["mcp list --json"]);
    expect(applied.recommendations).toEqual([
      {
        name: "notes",
        scope: "global",
        tools: ["lookup_note", "save_note"],
        recommendation: { exposure: "direct", pickTools: false, alternatives: ["codemode"] },
      },
    ]);
    expect(writes).toEqual(["add-mcp-server:reload-session"]);

    // Accepting the recommendation: an exposure-only change, without another status run.
    const direct = await h.service.proposeSettings("notes", "global", { exposure: "direct" });
    if (!direct.ok) throw new Error();
    expect((await h.service.apply(direct.proposal, { skipVerify: true })).result.ok).toBe(true);
    expect(readUser().mcpServers.notes.exposure).toBe("direct");
    expect(h.cliCalls).toHaveLength(1);
    expect(writes).toHaveLength(2);
  });

  it("asks to pick tools for a server with many tools", async () => {
    const h = harness();
    const outcome = await h.service.proposeAdd({
      name: "big",
      scope: "global",
      transport: "http",
      url: "https://big.example/mcp",
    });
    if (!outcome.ok) throw new Error();
    h.setList({
      servers: [
        connected(
          "big",
          Array.from({ length: 9 }, (_, i) => `t${i}`),
        ),
      ],
      errors: [],
    });
    const applied = await h.service.apply(outcome.proposal);
    expect(applied.recommendations[0]?.recommendation).toEqual({
      exposure: "hidden",
      pickTools: true,
      alternatives: ["codemode"],
    });
  });

  it("writes nothing when the user cancels; the key waits until the proposal is applied or discarded", async () => {
    const h = harness();
    h.setDecision(false);
    const preset = await h.service.proposePreset("brave-search", {
      BRAVE_API_KEY: { kind: "secret-storage", variable: "BRAVE_API_KEY", value: "brave-secret" },
    });
    if (!preset.ok) throw new Error();
    const applied = await h.service.apply(preset.proposal);
    expect(applied.result).toMatchObject({ ok: false, reason: "declined" });
    expect(fs.existsSync(userFile())).toBe(false);
    expect(h.secrets.size).toBe(0);
    expect(h.cliCalls).toHaveLength(0);
    // The settings view keeps a declined proposal: applying it later stores the key it was made with.
    h.setDecision(true);
    expect((await h.service.apply(preset.proposal)).result).toMatchObject({ ok: true });
    expect(h.secrets.get("BRAVE_API_KEY")).toBe("brave-secret");
  });

  it("drops the waiting key when a declined proposal is discarded", async () => {
    const h = harness();
    h.setDecision(false);
    const preset = await h.service.proposePreset("brave-search", {
      BRAVE_API_KEY: { kind: "secret-storage", variable: "BRAVE_API_KEY", value: "brave-secret" },
    });
    if (!preset.ok) throw new Error();
    await h.service.apply(preset.proposal);
    h.service.discard(preset.proposal);
    h.setDecision(true);
    expect((await h.service.apply(preset.proposal)).result).toMatchObject({ ok: true });
    expect(h.secrets.size).toBe(0);
  });

  it("stores a preset's key only after the write", async () => {
    const h = harness();
    const preset = await h.service.proposePreset("brave-search", {
      BRAVE_API_KEY: { kind: "secret-storage", variable: "BRAVE_API_KEY", value: "brave-secret" },
    });
    if (!preset.ok) throw new Error();
    expect(preset.proposal.after).not.toContain("brave-secret");
    expect(h.secrets.size).toBe(0);
    await h.service.apply(preset.proposal);
    expect(h.secrets.get("BRAVE_API_KEY")).toBe("brave-secret");
    expect(readUser().mcpServers["brave-search"]).toMatchObject({
      exposure: "direct",
      env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" },
    });
    // The verification run gets the stored key, and so do sessions.
    expect(h.cliCalls[0]?.env).toEqual({ BRAVE_API_KEY: "brave-secret" });
    expect(await h.service.getLaunchEnv()).toEqual({ BRAVE_API_KEY: "brave-secret" });
  });

  it("refuses a stale proposal", async () => {
    const h = harness();
    fs.writeFileSync(userFile(), '{ "mcpServers": {} }\n');
    const outcome = await h.service.proposeAdd({ name: "a", scope: "global", transport: "stdio", command: "a" });
    if (!outcome.ok) throw new Error();
    fs.writeFileSync(userFile(), '{ "mcpServers": { "z": { "command": "z" } } }\n');
    expect((await h.service.apply(outcome.proposal)).result).toMatchObject({ ok: false, reason: "stale" });
    expect(readUser()).toEqual({ mcpServers: { z: { command: "z" } } });
  });
});

describe("rollback", () => {
  it("puts the previous content back when Pi reports errors in the written file", async () => {
    const h = harness();
    const before = '{\n  "mcpServers": {\n    "keep": { "command": "k" }\n  }\n}\n';
    fs.writeFileSync(userFile(), before);
    const writes: unknown[] = [];
    h.service.onDidWrite((event) => writes.push(event));
    const outcome = await h.service.proposeAdd({ name: "x", scope: "global", transport: "stdio", command: "x" });
    if (!outcome.ok) throw new Error();
    h.setList({ servers: [], errors: [`${userFile()}: server "x": something Pi dislikes`] });
    let asked: string[] = [];
    const applied = await h.service.apply(outcome.proposal, {
      confirmRollback: async (errors) => {
        asked = errors;
        return true;
      },
    });
    expect(asked).toHaveLength(1);
    expect(applied).toMatchObject({ rolledBack: true, result: { ok: false, reason: "validation-failed" } });
    expect(fs.readFileSync(userFile(), "utf8")).toBe(before);
    // Sessions hear about it only after the rollback, so none keeps the rejected file.
    expect(writes).toEqual([{ proposal: outcome.proposal, followUp: ["reload-session"], rolledBack: true }]);
  });

  it("removes a file it created, and keeps the write when the user says so", async () => {
    const h = harness();
    const outcome = await h.service.proposeAdd({ name: "x", scope: "global", transport: "stdio", command: "x" });
    if (!outcome.ok) throw new Error();
    h.setList({ servers: [], errors: [`${userFile()}: bad`] });
    expect((await h.service.apply(outcome.proposal, { confirmRollback: async () => true })).rolledBack).toBe(true);
    expect(fs.existsSync(userFile())).toBe(false);

    const again = await h.service.proposeAdd({ name: "x", scope: "global", transport: "stdio", command: "x" });
    if (!again.ok) throw new Error();
    const kept = await h.service.apply(again.proposal, { confirmRollback: async () => false });
    expect(kept).toMatchObject({ rolledBack: false, verifyErrors: [`${userFile()}: bad`], result: { ok: true } });
    expect(fs.existsSync(userFile())).toBe(true);
  });
});

describe("project scope and trust", () => {
  beforeEach(() => {
    fs.writeFileSync(
      userFile(),
      JSON.stringify({ mcpServers: { shared: { command: "s", exposure: "direct" } } }, null, 2),
    );
  });

  it("creates an override to disable a user server in this project", async () => {
    const h = harness();
    const outcome = await h.service.proposeSettings("shared", "project", { enabled: false });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    expect(outcome.proposal.target).toMatchObject({
      kind: "project-mcp.json",
      scope: "project",
      path: path.join(ws, ".pi", "mcp.json"),
    });
    await h.service.apply(outcome.proposal, { skipVerify: true });
    expect(JSON.parse(fs.readFileSync(path.join(ws, ".pi", "mcp.json"), "utf8"))).toEqual({
      mcpServers: { shared: { enabled: false } },
    });
  });

  it("ignores the project file until Pi trusts the project", async () => {
    fs.mkdirSync(path.join(ws, ".pi"));
    fs.writeFileSync(
      path.join(ws, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { shared: { enabled: false }, extra: { command: "e" } } }),
    );
    const h = harness();
    let view = await h.service.load();
    expect(view.projectIgnored).toBe(true);
    expect(view.servers.map((s) => [s.name, s.config.enabled])).toEqual([["shared", undefined]]);
    fs.writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [ws]: true }));
    view = await h.service.load();
    expect(view.servers.map((s) => [s.name, s.config.enabled])).toEqual([
      ["shared", false],
      ["extra", undefined],
    ]);
  });

  it("does not edit project files in an untrusted VS Code workspace or without a folder", async () => {
    expect(
      await harness({ isWorkspaceTrusted: () => false }).service.proposeSettings("shared", "project", {
        enabled: false,
      }),
    ).toEqual({
      ok: false,
      error: { kind: "untrusted-workspace" },
    });
    expect(await harness({ workspaceFolder: () => undefined }).service.proposeRemove("shared", "project")).toEqual({
      ok: false,
      error: { kind: "no-workspace" },
    });
  });
});

describe("read-only when built-in MCP is replaced", () => {
  it("refuses edits but still reports status", async () => {
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-mcp-adapter"] }));
    const h = harness();
    expect(await h.service.proposeAdd({ name: "a", scope: "global", transport: "stdio", command: "a" })).toEqual({
      ok: false,
      error: { kind: "read-only", replacedBy: "npm:pi-mcp-adapter" },
    });
    expect((await h.service.tab()).replacedBy).toBe("npm:pi-mcp-adapter");
    expect((await h.service.refreshStatus()).ok).toBe(true);
    // A running session that shows the built-in /mcp wins over the static guess.
    h.service.setSessionReplacement(null);
    expect((await h.service.tab()).replacedBy).toBeUndefined();
  });
});

describe("import", () => {
  it("imports chosen servers, moves literals to secret storage, renames and skips duplicates", async () => {
    fs.writeFileSync(
      userFile(),
      JSON.stringify({ mcpServers: { github: { command: "other" }, fs: { command: "npx", args: ["-y", "fs"] } } }),
    );
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "gh"], env: { GITHUB_TOKEN: "ghp_literal$1" } },
          fs: { command: "npx", args: ["-y", "fs"] },
          ignored: { command: "x" },
        },
      }),
    );
    const h = harness();
    const [candidate] = h.service.scanImports();
    if (!candidate) throw new Error("nothing found");
    const result = await h.service.proposeImport({
      candidateId: candidate.id,
      names: ["github", "fs"],
      scope: "global",
      valueChoices: { github: { env: { GITHUB_TOKEN: { kind: "move-to-secret-storage", variable: "GITHUB_TOKEN" } } } },
    });
    expect(result.errors).toEqual([{ code: "namespace-clash", name: "fs", detail: "fs" }]);
    expect(result.renamed).toEqual({ "github-2": "github" });
    if (!result.outcome?.ok) throw new Error(JSON.stringify(result.outcome));
    expect(result.outcome.proposal.kind).toBe("import-mcp-servers");
    expect(result.outcome.proposal.after).not.toContain("ghp_literal");
    expect(h.secrets.size).toBe(0);
    await h.service.apply(result.outcome.proposal);
    expect(readUser().mcpServers["github-2"]).toEqual({
      command: "npx",
      args: ["-y", "gh"],
      env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
      exposure: "hidden",
      // A package runner in the user-level file runs from the home folder (audit S-1).
      cwd: "~",
    });
    // The literal was unescaped before it was stored.
    expect(h.secrets.get("GITHUB_TOKEN")).toBe("ghp_literal$1");
  });
});

describe("servers started by a package runner (audit S-1)", () => {
  it("run from the home folder when added to the user-level file, unless their paths are relative", async () => {
    const h = harness();
    const added = await h.service.proposeAddEntries(
      [
        { name: "search", entry: { command: "npx", args: ["-y", "search-server"] } },
        { name: "files", entry: { command: "npx", args: ["-y", "server-filesystem", "."] } },
        { name: "local", entry: { command: "node", args: ["/opt/server.js"] } },
        { name: "pinned", entry: { command: "uvx", args: ["fetch"], cwd: "/opt/mcp" } },
      ],
      "global",
    );
    if (!added.ok) throw new Error(JSON.stringify(added.error));
    const servers = JSON.parse(added.proposal.after).mcpServers;
    expect(servers.search.cwd).toBe("~");
    expect(servers.files.cwd).toBeUndefined();
    expect(servers.local.cwd).toBeUndefined();
    expect(servers.pinned.cwd).toBe("/opt/mcp");

    const draft = await h.service.proposeAdd({
      name: "fetch",
      scope: "global",
      transport: "stdio",
      command: "uvx",
      args: ["mcp-server-fetch"],
    });
    if (!draft.ok) throw new Error(JSON.stringify(draft.error));
    expect(JSON.parse(draft.proposal.after).mcpServers.fetch.cwd).toBe("~");

    // A project's own file is the project's: its servers run there by design.
    const project = await h.service.proposeAddEntries(
      [{ name: "search", entry: { command: "npx", args: ["-y", "search-server"] } }],
      "project",
    );
    if (!project.ok) throw new Error(JSON.stringify(project.error));
    expect(JSON.parse(project.proposal.after).mcpServers.search.cwd).toBeUndefined();
  });

  it("are flagged in the MCP tab, and the fix is a normal proposal", async () => {
    fs.writeFileSync(
      userFile(),
      JSON.stringify(
        {
          mcpServers: {
            "brave-search": { command: "npx", args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"] },
            files: { command: "npx", args: ["-y", "server-filesystem", "."] },
            fixed: { command: "npx", args: ["-y", "x"], cwd: "~" },
          },
        },
        null,
        2,
      ),
    );
    const h = harness();
    const tab = await h.service.tab();
    expect(Object.fromEntries(tab.servers.map((s) => [s.name, s.packageRunner]))).toEqual({
      "brave-search": "fixable",
      files: "relative-paths",
      fixed: undefined,
    });
    expect(await h.service.proposeHomeCwd("files")).toEqual({ ok: false, error: { kind: "no-change" } });
    expect(await h.service.proposeHomeCwd("missing")).toEqual({
      ok: false,
      error: { kind: "not-found", name: "missing" },
    });
    const outcome = await h.service.proposeHomeCwd("brave-search");
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    expect(outcome.proposal).toMatchObject({ kind: "update-mcp-server", target: { scope: "user" } });
    await h.service.apply(outcome.proposal, { skipVerify: true });
    expect(h.consented).toHaveLength(1);
    expect(readUser().mcpServers["brave-search"]).toEqual({
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"],
      cwd: "~",
    });
    expect((await h.service.tab()).servers.find((s) => s.name === "brave-search")?.packageRunner).toBeUndefined();
  });

  it("the settings intent checks the name", async () => {
    const h = harness();
    const reply = await handleMcpIntent(
      h.service,
      "mcp.proposeHomeCwd",
      { name: "__proto__" },
      {
        remote: false,
        openExternal: async () => undefined,
      },
    );
    expect(reply).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });
});

describe("multi-root workspaces", () => {
  it("follow the chosen folder, and do not show one folder's status for another", async () => {
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    let folder = ws;
    const h = harness({ workspaceFolder: () => folder });
    h.setList({ servers: [connected("a", ["t"])], errors: [] });
    await h.service.refreshStatus();
    expect((await h.service.tab()).status.state).toBe("done");
    folder = other;
    const tab = await h.service.tab();
    expect(tab.projectFile.path).toBe(path.join(other, ".pi", "mcp.json"));
    expect(tab.status.state).toBe("never");
    await h.service.refreshStatus();
    expect((await h.service.tab()).status.state).toBe("done");
  });
});

describe("status", () => {
  it("shares one pi mcp list run between concurrent refreshes", async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.service.refreshStatus(), h.service.refreshStatus()]);
    expect(a).toBe(b);
    expect(h.cliCalls).toHaveLength(1);
    expect((await h.service.tab()).status.state).toBe("done");
  });
});

describe("settings intents", () => {
  it("returns validation errors in the reply and other failures as SettingsError", async () => {
    const h = harness();
    const context = { remote: false, openExternal: async () => true };
    const bad = await handleMcpIntent(
      h.service,
      "mcp.proposeAdd",
      { draft: { name: "bad name", scope: "global", transport: "stdio", command: "x" } },
      context,
    );
    expect(bad).toEqual({ ok: true, data: { error: { code: "invalid-name", name: "bad name" } } });
    const good = await handleMcpIntent(
      h.service,
      "mcp.proposeAdd",
      { draft: { name: "ok", scope: "global", transport: "stdio", command: "x" } },
      context,
    );
    expect(good.ok && good.data.proposal?.kind).toBe("add-mcp-server");
    const missing = await handleMcpIntent(h.service, "mcp.proposeRemove", { name: "nope", scope: "global" }, context);
    expect(missing).toEqual({ ok: false, error: { code: "not-found", message: "nope" } });
    const scan = await handleMcpIntent(h.service, "mcp.scanImports", {}, context);
    expect(scan).toEqual({ ok: true, data: { candidates: [] } });
  });
});

describe("secrets never reach the settings view", () => {
  it("keeps literal values, stored variables and other apps' tokens out of the MCP tab and the scan reply", async () => {
    const SECRETS = ["file-env-secret-1", "file-header-secret-2", "stored-secret-3", "ghp_imported4", "sk-imported5"];
    fs.writeFileSync(
      userFile(),
      JSON.stringify({
        mcpServers: {
          local: { command: "node", args: ["s.mjs"], env: { API_KEY: SECRETS[0], REF: "${STORED}" } },
          remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${SECRETS[1]}` } },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          gh: { command: "npx", args: ["-y", "gh"], env: { GITHUB_TOKEN: SECRETS[3] } },
          api: { type: "http", url: "https://api.example.com/mcp", headers: { "X-Api-Key": SECRETS[4] } },
        },
      }),
    );
    const h = harness();
    h.secrets.set("STORED", SECRETS[2] as string);
    const context = { remote: false, openExternal: async () => true };
    const scan = await handleMcpIntent(h.service, "mcp.scanImports", {}, context);
    const tab = await h.service.tab();
    expect(tab.importCandidates).toHaveLength(1);
    const serialized = JSON.stringify({ scan, tab });
    for (const secret of SECRETS) expect(serialized, secret).not.toContain(secret);
  });
});

describe("telling sessions about changes", () => {
  it("sends the follow-up only after pi mcp list checked the written file", async () => {
    const h = harness();
    const order: string[] = [];
    h.service.onDidWrite((event) => order.push(`write:${event.followUp.join(",")}:${h.cliCalls.length}`));
    const outcome = await h.service.proposeAdd({ name: "x", scope: "global", transport: "stdio", command: "x" });
    if (!outcome.ok) throw new Error();
    await h.service.apply(outcome.proposal);
    expect(order).toEqual(["write:reload-session:1"]);
  });

  it("restarts sessions when a variable they use is stored, changed or removed, and not for others", async () => {
    fs.writeFileSync(
      userFile(),
      JSON.stringify({ mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } } } }),
    );
    const h = harness();
    let restarts = 0;
    h.service.onDidChangeLaunchEnv(() => restarts++);
    // Before any session launched there is nothing to restart.
    await h.service.storeSecret("GITHUB_TOKEN", "one");
    expect(restarts).toBe(0);
    expect(await h.service.getLaunchEnv()).toEqual({ GITHUB_TOKEN: "one" }); // a session starts
    await h.service.storeSecret("GITHUB_TOKEN", "two");
    expect(restarts).toBe(1);
    await h.service.storeSecret("UNUSED", "x");
    expect(restarts).toBe(1);
    await h.service.deleteSecret("GITHUB_TOKEN");
    expect(restarts).toBe(2);
  });

  it("asks for a restart instead of a reload when a write enables a server that needs a stored variable", async () => {
    fs.writeFileSync(
      userFile(),
      JSON.stringify({
        mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" }, enabled: false } },
      }),
    );
    const h = harness();
    h.secrets.set("GITHUB_TOKEN", "stored");
    expect(await h.service.getLaunchEnv()).toEqual({}); // a session starts: the server is off
    const writes: string[][] = [];
    h.service.onDidWrite((event) => writes.push(event.followUp));
    const outcome = await h.service.proposeSettings("gh", "global", { enabled: true });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    await h.service.apply(outcome.proposal);
    expect(writes).toEqual([[...outcome.proposal.followUp, "restart-session"]]);
  });
});
