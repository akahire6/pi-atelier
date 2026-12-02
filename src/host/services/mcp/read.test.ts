import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileSnapshot } from "./ports";
import { buildConfigView, parseMcpFile } from "./read";
import { detectMcpReplacement, detectReplacementFromCommands } from "./replacement";
import { readProjectTrust } from "./trust";

function snapshot(file: string, json: unknown | undefined): FileSnapshot {
  if (json === undefined) return { path: file, exists: false, text: "", hash: null };
  const text = typeof json === "string" ? json : `${JSON.stringify(json, null, 2)}\n`;
  return { path: file, exists: true, text, hash: "h" };
}

const USER = "/agent/mcp.json";
const PROJECT = "/work/.pi/mcp.json";

describe("parseMcpFile", () => {
  it("accepts strict JSON only, like Pi", () => {
    expect(parseMcpFile("mcp.json", snapshot(USER, '{ "mcpServers": {} }')).json).toEqual({ mcpServers: {} });
    expect(parseMcpFile("mcp.json", snapshot(USER, '{ // c\n "mcpServers": {} }')).parseError).toBeDefined();
    expect(parseMcpFile("mcp.json", snapshot(USER, '{ "mcpServers": [] }')).parseError).toMatch(/mcpServers/);
    expect(parseMcpFile("mcp.json", snapshot(USER, "   ")).parseError).toBe("empty file");
    expect(parseMcpFile("mcp.json", snapshot(USER, undefined)).parseError).toBeUndefined();
  });
});

describe("buildConfigView", () => {
  const user = parseMcpFile(
    "mcp.json",
    snapshot(USER, {
      $schema: "x",
      mcpServers: {
        a: { command: "a-cmd", exposure: "direct" },
        b: { url: "https://b.example/mcp" },
        c: { command: "c-cmd", toolExposure: { "get_*": "direct" } },
        "my-tool": { command: "t" },
        "bad name": { command: "x" },
      },
    }),
  );
  const project = parseMcpFile(
    "project-mcp.json",
    snapshot(PROJECT, {
      mcpServers: {
        a: { enabled: false },
        b: { command: "b-local" },
        d: { url: "http://localhost:9/mcp" },
        e: { exposure: "direct" },
        my_tool: { command: "clash" },
      },
    }),
  );

  it("shows user servers only when the project is not trusted", () => {
    for (const trust of [null, false] as const) {
      const view = buildConfigView(user, project, trust);
      expect(view.servers.map((s) => s.name)).toEqual(["a", "b", "c", "my-tool"]);
      expect(view.projectIgnored).toBe(true);
      expect(view.ignoredProjectServers).toEqual(["a", "b", "d", "e", "my_tool"]);
      expect(view.errors).toEqual([{ code: "invalid-name", name: "bad name" }]);
    }
  });

  it("merges a trusted project like Pi: overrides, replacements, appended names", () => {
    const view = buildConfigView(user, project, true);
    expect(view.projectIgnored).toBe(false);
    expect(view.servers.map((s) => [s.name, s.scope])).toEqual([
      ["a", "global"],
      ["b", "project"],
      ["c", "global"],
      ["my-tool", "global"],
      ["d", "project"],
    ]);
    const a = view.servers[0];
    expect(a?.config).toMatchObject({ command: "a-cmd", exposure: "direct", enabled: false });
    expect(a?.overriddenBy).toBe(PROJECT);
    expect(a?.source).toBe(USER);
    expect(a?.raw).toEqual({ command: "a-cmd", exposure: "direct" });
    const b = view.servers[1];
    expect(b?.replaces).toBe(USER);
    expect(b?.config).toEqual({ command: "b-local" });
    // An override without a user-level server and a namespace clash are reported, as Pi does.
    expect(view.errors).toEqual(
      expect.arrayContaining([
        { code: "override-without-base", name: "e" },
        { code: "namespace-clash", name: "my_tool", detail: "my-tool" },
      ]),
    );
  });

  it("works without a project file or workspace", () => {
    const view = buildConfigView(user, undefined, null);
    expect(view.project).toBeUndefined();
    expect(view.projectIgnored).toBe(false);
    expect(view.servers).toHaveLength(4);
  });

  it("lets the project's autoEnableCodemode win", () => {
    const u = parseMcpFile("mcp.json", snapshot(USER, { autoEnableCodemode: true, mcpServers: {} }));
    const p = parseMcpFile("project-mcp.json", snapshot(PROJECT, { autoEnableCodemode: false }));
    expect(buildConfigView(u, p, true).autoEnableCodemode).toBe(false);
    expect(buildConfigView(u, p, null).autoEnableCodemode).toBe(true);
  });
});

describe("readProjectTrust", () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-mcp-trust-")));
    fs.mkdirSync(path.join(root, "agent"));
    fs.mkdirSync(path.join(root, "parent", "project"), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (data: unknown) => fs.writeFileSync(path.join(root, "agent", "trust.json"), JSON.stringify(data));

  it("is undecided without trust.json", () => {
    expect(readProjectTrust(path.join(root, "agent"), path.join(root, "parent", "project")).trusted).toBeNull();
  });

  it("uses the nearest decision, walking up from the project", () => {
    const project = path.join(root, "parent", "project");
    write({ [path.join(root, "parent")]: true });
    expect(readProjectTrust(path.join(root, "agent"), project)).toEqual({
      trusted: true,
      decidedAt: path.join(root, "parent"),
    });
    write({ [path.join(root, "parent")]: true, [project]: false });
    expect(readProjectTrust(path.join(root, "agent"), project).trusted).toBe(false);
    write({ [project]: null, [path.join(root, "parent")]: false });
    expect(readProjectTrust(path.join(root, "agent"), project).trusted).toBe(false);
  });

  it("resolves symlinks like Pi (realpath)", () => {
    const link = path.join(root, "link");
    fs.symlinkSync(path.join(root, "parent", "project"), link);
    write({ [path.join(root, "parent", "project")]: true });
    expect(readProjectTrust(path.join(root, "agent"), link).trusted).toBe(true);
  });

  it("treats an unreadable trust.json as undecided and says why", () => {
    fs.writeFileSync(path.join(root, "agent", "trust.json"), "{ nope");
    const result = readProjectTrust(path.join(root, "agent"), root);
    expect(result.trusted).toBeNull();
    expect(result.error).toBeDefined();
  });

  it("never writes trust.json", () => {
    readProjectTrust(path.join(root, "agent"), root);
    expect(fs.existsSync(path.join(root, "agent", "trust.json"))).toBe(false);
  });
});

describe("detectMcpReplacement", () => {
  it("finds pi-mcp-adapter as a package, an extension path or an extension folder", () => {
    expect(detectMcpReplacement({ userSettings: JSON.stringify({ packages: ["npm:pi-mcp-adapter"] }) })).toEqual({
      kind: "package",
      name: "npm:pi-mcp-adapter",
    });
    expect(
      detectMcpReplacement({
        userSettings: JSON.stringify({ packages: [{ source: "git:github.com/x/pi-mcp-adapter" }] }),
      }),
    ).toMatchObject({ kind: "package" });
    expect(detectMcpReplacement({ projectSettings: JSON.stringify({ extensions: ["./ext/pi-mcp-adapter"] }) })).toEqual(
      {
        kind: "extension",
        name: "./ext/pi-mcp-adapter",
      },
    );
    expect(detectMcpReplacement({ userExtensionEntries: ["hello.ts", "pi-mcp-adapter"] })).toEqual({
      kind: "extension",
      name: "pi-mcp-adapter",
    });
  });

  it("ignores excluded entries and reports -builtin:mcp, with project settings winning", () => {
    expect(
      detectMcpReplacement({ userSettings: JSON.stringify({ extensions: ["-./pi-mcp-adapter"] }) }),
    ).toBeUndefined();
    expect(detectMcpReplacement({ userSettings: JSON.stringify({ extensions: ["-builtin:mcp"] }) })).toEqual({
      kind: "disabled",
      name: "-builtin:mcp",
    });
    expect(
      detectMcpReplacement({
        userSettings: JSON.stringify({ extensions: ["-builtin:mcp"] }),
        projectSettings: JSON.stringify({ extensions: ["+builtin:mcp"] }),
      }),
    ).toBeUndefined();
    expect(detectMcpReplacement({ userSettings: "not json" })).toBeUndefined();
    expect(detectMcpReplacement({})).toBeUndefined();
  });

  it("reads a running session's commands", () => {
    expect(
      detectReplacementFromCommands([
        { name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp", source: "builtin" } },
      ]),
    ).toBeNull();
    expect(
      detectReplacementFromCommands([
        {
          name: "mcp",
          source: "extension",
          sourceInfo: { path: "/x/node_modules/pi-mcp-adapter/index.ts", source: "npm" },
        },
      ]),
    ).toEqual({ kind: "command", name: "/x/node_modules/pi-mcp-adapter/index.ts" });
    expect(detectReplacementFromCommands([{ name: "other" }])).toBeUndefined();
  });
});
