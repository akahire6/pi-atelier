// MCP management end to end: the real Pi (pinned devDependency) in a temp sandbox, the fake stdio MCP server
// and the scripted mock model. The server is added through McpService (consent auto-approved by a fake), Pi's
// own `pi mcp list --json` verifies it, the exposure recommended for local models is applied, and a real Pi
// session lets the model call one of its tools. Nothing touches the real ~/.pi/agent.
import fs from "node:fs";
import path from "node:path";
import type { ConfigProposal } from "@shared/proposals";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpConfigIo, createMcpPiCli } from "../../src/host/services/mcp/io";
import type { McpSecretStore } from "../../src/host/services/mcp/ports";
import { McpService } from "../../src/host/services/mcp/service";
import {
  type MockOpenAIServer,
  startMockOpenAIServer,
  text,
  toolCall,
  toolNames,
  toolResults,
} from "../mocks/openai-server";
import { createPiSandbox, FAKE_MCP_SERVER, PiHarness, type PiSandbox, piCliPath, runPiCli } from "../mocks/pi-harness";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function memorySecrets(): McpSecretStore {
  const data = new Map<string, string>();
  return {
    get: async (name) => data.get(name),
    set: async (name, value) => void data.set(name, value),
    delete: async (name) => void data.delete(name),
    names: () => [...data.keys()],
  };
}

let server: MockOpenAIServer;
let sandbox: PiSandbox;
let pi: PiHarness | undefined;

beforeEach(async () => {
  server = await startMockOpenAIServer();
  sandbox = createPiSandbox({ baseUrl: server.baseUrl });
});

afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await server.close();
  sandbox.cleanup();
});

function createService(consented: ConfigProposal[]): McpService {
  const io = createMcpConfigIo({
    backupDir: path.join(sandbox.root, "backups"),
    confirm: async (proposal) => {
      consented.push(proposal);
      return true;
    },
  });
  // The same binary and the same hermetic environment the harness uses (PI_CODING_AGENT_DIR = sandbox).
  const cli = createMcpPiCli(async () => ({
    cli: { command: process.execPath, prefixArgs: [piCliPath()] },
    env: sandbox.env,
  }));
  return new McpService({
    io,
    cli,
    secrets: memorySecrets(),
    logger: quiet,
    agentDir: () => sandbox.agentDir,
    workspaceFolder: () => sandbox.cwd,
    homeDir: sandbox.home,
    platform: process.platform,
    isWorkspaceTrusted: () => true,
    hasEnvironmentVariable: () => false,
    contextWindow: () => 8192,
  });
}

describe("MCP management with the real Pi", () => {
  it("adds the fake server, verifies it with pi mcp list, and the model calls its tool directly", async () => {
    const logFile = path.join(sandbox.root, "mcp-calls.jsonl");
    const mcpJson = path.join(sandbox.agentDir, "mcp.json");
    const consented: ConfigProposal[] = [];
    const service = createService(consented);
    const reloads: string[] = [];
    service.onDidWrite((event) => reloads.push(event.followUp.join(",")));

    // 1. Add: the new entry is written hidden first (services.md §6.8).
    const added = await service.proposeAdd({
      name: "notes",
      scope: "global",
      transport: "stdio",
      command: process.execPath,
      args: [FAKE_MCP_SERVER],
      env: { FAKE_MCP_LOG: logFile },
    });
    if (!added.ok) throw new Error(JSON.stringify(added.error));
    expect(fs.existsSync(mcpJson)).toBe(false);
    const applied = await service.apply(added.proposal, { confirmRollback: async () => false });
    expect(applied.result.ok).toBe(true);
    expect(consented).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(mcpJson, "utf8")).mcpServers.notes.exposure).toBe("hidden");

    // 2. Pi's own verification connected to the server and found its two tools.
    expect(applied.verifyErrors).toEqual([]);
    expect(applied.status?.ok).toBe(true);
    const listed = applied.status?.ok ? applied.status.list.servers.find((s) => s.name === "notes") : undefined;
    expect(listed).toMatchObject({ state: "connected", exposure: "hidden", tools: ["lookup_note", "save_note"] });
    expect(applied.recommendations).toEqual([
      expect.objectContaining({
        name: "notes",
        tools: ["lookup_note", "save_note"],
        recommendation: expect.objectContaining({ exposure: "direct" }),
      }),
    ]);

    // 3. Apply the recommendation (two tools → direct).
    const direct = await service.proposeSettings("notes", "global", { exposure: "direct" });
    if (!direct.ok) throw new Error(JSON.stringify(direct.error));
    expect((await service.apply(direct.proposal, { skipVerify: true })).result.ok).toBe(true);
    expect(reloads).toEqual(["reload-session", "reload-session"]);

    const check = await runPiCli(sandbox, ["mcp", "list", "--json"]);
    expect(check.code).toBe(0);
    const listing = JSON.parse(check.stdout) as {
      servers: { name: string; state: string; exposure: string; tools: string[] }[];
      errors: string[];
    };
    expect(listing.errors).toEqual([]);
    expect(listing.servers).toEqual([
      expect.objectContaining({
        name: "notes",
        state: "connected",
        exposure: "direct",
        tools: ["lookup_note", "save_note"],
      }),
    ]);
    const tab = await service.tab();
    expect(tab.servers[0]).toMatchObject({ name: "notes", exposure: "direct", state: "connected" });

    // 4. A real session: the model sees mcp__notes__* declared and calls one.
    server.enqueue([toolCall("mcp__notes__lookup_note", { key: "greeting" }, { id: "call_notes" })], (request) => [
      text(`Note: ${toolResults(request)[0]?.text}`),
    ]);
    pi = await PiHarness.start({ sandbox });
    const outcome = await pi.promptAndSettle("Look up the greeting note", { timeoutMs: 30_000 });
    const first = server.requests[0];
    if (!first) throw new Error("the model got no request");
    expect(toolNames(first)).toEqual(expect.arrayContaining(["mcp__notes__lookup_note", "mcp__notes__save_note"]));
    expect(outcome.text).toBe("Note: hello from fake-mcp");
    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: { name?: string } });
    expect(calls.filter((call) => call.method === "tools/call").map((call) => call.params?.name)).toEqual([
      "lookup_note",
    ]);
  });
});
