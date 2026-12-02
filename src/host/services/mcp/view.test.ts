// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" references in config files
import { describe, expect, it } from "vitest";
import type { McpServerEntry } from "./read";
import { buildConfigView, parseMcpFile } from "./read";
import { interpretMcpList } from "./status";
import { buildMcpTab, directTools, serverVM, usesOAuth } from "./view";

const SECRET = "sk-live-0123456789";

function entry(name: string, config: Record<string, unknown>): McpServerEntry {
  return { name, scope: "global", source: "/agent/mcp.json", raw: config, config: config as never };
}

describe("serverVM", () => {
  it("never carries literal values", () => {
    const vm = serverVM(
      entry("api", { command: "x", env: { KEY: SECRET, REF: "${TOKEN}", CMD: "!pass show x" } }),
      undefined,
      () => false,
    );
    expect(JSON.stringify(vm)).not.toContain(SECRET);
    expect(vm.env).toEqual({
      KEY: { kind: "literal" },
      REF: { kind: "env", names: ["TOKEN"], mixed: false },
      CMD: { kind: "command" },
    });
    expect(vm.missingEnv).toEqual(["TOKEN"]);
    expect(vm.transport).toBe("stdio");
  });

  it("marks OAuth servers", () => {
    expect(usesOAuth({ url: "https://x/mcp" })).toBe(true);
    expect(usesOAuth({ url: "https://x/mcp", headers: { authorization: "Bearer ${T}" } })).toBe(false);
    expect(usesOAuth({ url: "https://x/mcp", auth: { provider: "github" } })).toBe(false);
    expect(usesOAuth({ url: "https://x/mcp", headers: { Authorization: "x" }, oauth: { clientId: "c" } })).toBe(true);
    expect(usesOAuth({ command: "x" })).toBe(false);
  });

  it("adds status and per-tool exposure", () => {
    const config = { command: "x", exposure: "hidden", toolExposure: { lookup_note: "direct", "save_*": "deferred" } };
    const status = interpretMcpList(
      {
        code: 0,
        stdout: JSON.stringify({
          servers: [
            {
              name: "notes",
              enabled: true,
              state: "connected",
              tools: ["lookup_note", "save_note", "other"],
              resources: true,
            },
          ],
          errors: [],
        }),
        stderr: "",
        timedOut: false,
      },
      1,
    );
    const listed = status.ok ? status.list.servers[0] : undefined;
    const vm = serverVM(entry("notes", config), listed, () => true);
    expect(vm.state).toBe("connected");
    expect(vm.resources).toBe(true);
    expect(vm.tools).toEqual([
      { name: "lookup_note", exposure: "direct", overridden: true },
      { name: "save_note", exposure: "deferred", overridden: true },
      { name: "other", exposure: "hidden", overridden: false },
    ]);
    expect(directTools(config as never, ["lookup_note", "save_note", "other"])).toEqual(["lookup_note"]);
  });
});

describe("buildMcpTab", () => {
  it("assembles files, servers, status and presets", () => {
    const user = parseMcpFile("mcp.json", {
      path: "/agent/mcp.json",
      exists: true,
      text: JSON.stringify({ mcpServers: { a: { command: "a" }, "bad name": { command: "b" } } }),
      hash: "h",
    });
    const project = parseMcpFile("project-mcp.json", {
      path: "/w/.pi/mcp.json",
      exists: true,
      text: "{ oops",
      hash: "p",
    });
    const tab = buildMcpTab({
      view: buildConfigView(user, project, true),
      projectPathFallback: ".pi/mcp.json",
      statusState: "never",
      candidates: [],
      replacement: { kind: "package", name: "npm:pi-mcp-adapter" },
      contextWindow: 8192,
      hasVariable: () => false,
    });
    expect(tab.userFile).toEqual({ kind: "mcp.json", path: "/agent/mcp.json", exists: true });
    expect(tab.projectFile.parseError).toBeDefined();
    expect(tab.servers.map((s) => s.name)).toEqual(["a"]);
    expect(tab.validationErrors).toEqual([{ code: "invalid-name", name: "bad name" }]);
    expect(tab.status).toEqual({ state: "never", errors: [] });
    expect(tab.replacedBy).toBe("npm:pi-mcp-adapter");
    expect(tab.contextWindow).toBe(8192);
    expect(tab.presets[0]?.installed).toBe(false);
  });
});
