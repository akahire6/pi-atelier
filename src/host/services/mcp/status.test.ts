import { describe, expect, it } from "vitest";
import type { McpPiCli, PiCliRunResult } from "./ports";
import { errorsCausedByWrite, findListServer, interpretMcpList, runMcpList } from "./status";

// Recorded shape of `pi mcp list --json` on Pi 1.0.2 (exit code 1: one server failed).
const LIST_1_0 = JSON.stringify(
  {
    servers: [
      {
        name: "notes",
        scope: "global",
        source: "/agent/mcp.json",
        enabled: true,
        exposure: "direct",
        transport: "node fake-mcp.mjs",
        state: "connected",
        tools: ["lookup_note", "save_note"],
        toolExposure: { save_note: "hidden" },
        resources: 2,
        resourceTemplates: 0,
      },
      {
        name: "broken",
        scope: "project",
        source: "/work/.pi/mcp.json",
        override: "/work/.pi/mcp.json",
        enabled: true,
        exposure: "codemode",
        transport: "nope",
        state: "failed",
        tools: [],
        error: "spawn nope ENOENT",
      },
      {
        name: "off",
        scope: "global",
        source: "/agent/mcp.json",
        enabled: false,
        exposure: "codemode",
        transport: "x",
        state: "disabled",
        tools: [],
      },
    ],
    errors: ['/agent/mcp.json: server "bad name": invalid name'],
    note: "/work/.pi/mcp.json is ignored because the project is not trusted.",
  },
  null,
  2,
);

const run = (stdout: string, extra: Partial<PiCliRunResult> = {}): PiCliRunResult => ({
  code: 1,
  stdout,
  stderr: "",
  timedOut: false,
  ...extra,
});

describe("interpretMcpList", () => {
  it("parses stdout even with exit code 1", () => {
    const status = interpretMcpList(run(LIST_1_0), 5);
    if (!status.ok) throw new Error(status.detail);
    expect(status.exitCode).toBe(1);
    expect(status.checkedAt).toBe(5);
    expect(status.list.servers.map((s) => [s.name, s.state])).toEqual([
      ["notes", "connected"],
      ["broken", "failed"],
      ["off", "disabled"],
    ]);
    expect(status.list.servers[0]).toMatchObject({ resources: 2, toolExposure: { save_note: "hidden" } });
    expect(status.list.servers[1]).toMatchObject({ override: "/work/.pi/mcp.json", error: "spawn nope ENOENT" });
    expect(status.list.errors).toHaveLength(1);
    expect(status.list.note).toMatch(/not trusted/);
  });

  it("accepts resources: true (Pi 1.2.0 and later)", () => {
    const json = JSON.parse(LIST_1_0);
    json.servers[0].resources = true;
    const status = interpretMcpList(run(JSON.stringify(json), { code: 0 }), 0);
    expect(status.ok && status.list.servers[0]?.resources).toBe(true);
  });

  it("reports spawn errors, timeouts and unusable output", () => {
    expect(interpretMcpList(run("", { code: null, spawnError: "pi-not-found" }), 0)).toMatchObject({
      ok: false,
      failure: "spawn",
    });
    expect(interpretMcpList(run("", { code: null, timedOut: true, stderr: "waiting\n" }), 0)).toMatchObject({
      ok: false,
      failure: "timeout",
      detail: "waiting",
    });
    expect(interpretMcpList(run("Error: unknown command", { stderr: "boom" }), 0)).toMatchObject({
      ok: false,
      failure: "unparsable",
      detail: "boom",
    });
  });
});

describe("runMcpList", () => {
  it("runs `pi mcp list --json` in the workspace with the MCP variables", async () => {
    const calls: { args: string[]; cwd: string; env?: Record<string, string> }[] = [];
    const cli: McpPiCli = {
      run: async (args, options) => {
        calls.push({ args, cwd: options.cwd, ...(options.env ? { env: options.env } : {}) });
        return run(LIST_1_0, { code: 0 });
      },
    };
    const status = await runMcpList(cli, { cwd: "/work", env: { TOKEN: "t" } }, () => 7);
    expect(calls).toEqual([{ args: ["mcp", "list", "--json"], cwd: "/work", env: { TOKEN: "t" } }]);
    expect(findListServer(status, "notes")?.tools).toEqual(["lookup_note", "save_note"]);
  });
});

describe("errorsCausedByWrite", () => {
  it("keeps the errors about the written file or the written servers", () => {
    const status = interpretMcpList(
      run(
        JSON.stringify({
          servers: [],
          errors: [
            '/agent/mcp.json: server "x": bad',
            '/work/.pi/mcp.json: server "y": bad',
            'other: server "mine": bad',
          ],
        }),
      ),
      0,
    );
    expect(errorsCausedByWrite(status, "/agent/mcp.json", ["mine"])).toEqual([
      '/agent/mcp.json: server "x": bad',
      'other: server "mine": bad',
    ]);
  });
});
