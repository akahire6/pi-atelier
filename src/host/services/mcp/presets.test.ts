// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" references in config files
import { BRAVE_SEARCH_MCP_PRESET, validateMcpServerConfig } from "@shared/mcp";
import { describe, expect, it } from "vitest";
import { parsePastedServers, splitCommandLine } from "./drafts";
import { findPreset, presetEntry, presetInstalledAs, presetVMs } from "./presets";

describe("Brave Search preset", () => {
  it("is found by id and keeps its reference without a choice", () => {
    expect(findPreset("brave-search")).toBe(BRAVE_SEARCH_MCP_PRESET);
    const { entry, store, literalWarning } = presetEntry(BRAVE_SEARCH_MCP_PRESET, {});
    expect(entry).toEqual({
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
      cwd: "~",
      env: { BRAVE_API_KEY: "${BRAVE_API_KEY}", BRAVE_MCP_ENABLED_TOOLS: "brave_web_search brave_llm_context" },
      exposure: "direct",
      timeout: 30,
    });
    expect(store).toEqual([]);
    expect(literalWarning).toBe(false);
    expect(validateMcpServerConfig("brave-search", entry).ok).toBe(true);
  });

  it("applies each key choice", () => {
    expect(
      presetEntry(BRAVE_SEARCH_MCP_PRESET, {
        BRAVE_API_KEY: { kind: "secret-storage", variable: "BRAVE_API_KEY", value: "k" },
      }),
    ).toMatchObject({
      entry: { env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" } },
      store: [{ variable: "BRAVE_API_KEY", value: "k" }],
    });
    expect(
      presetEntry(BRAVE_SEARCH_MCP_PRESET, {
        BRAVE_API_KEY: { kind: "command", command: "security find-generic-password -s brave -w" },
      }).entry.env,
    ).toMatchObject({ BRAVE_API_KEY: "!security find-generic-password -s brave -w" });
    const literal = presetEntry(BRAVE_SEARCH_MCP_PRESET, { BRAVE_API_KEY: { kind: "literal", value: "abc" } });
    expect(literal.literalWarning).toBe(true);
    expect((literal.entry.env as Record<string, string>).BRAVE_API_KEY).toBe("abc");
    // The preset object itself is never changed.
    expect(BRAVE_SEARCH_MCP_PRESET.config).toMatchObject({ env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" } });
  });

  it("is recognized when installed under another name or version", () => {
    const servers = [
      { name: "search", config: { command: "npx", args: ["-y", "@brave/brave-search-mcp-server@2.0.1"] } },
      { name: "other", config: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"] } },
    ];
    expect(presetInstalledAs(BRAVE_SEARCH_MCP_PRESET, servers)).toBe("search");
    expect(presetInstalledAs(BRAVE_SEARCH_MCP_PRESET, servers.slice(1))).toBeUndefined();
    expect(presetVMs(servers.slice(1), () => false)).toEqual([
      { id: "brave-search", name: "brave-search", installed: false, missingEnv: ["BRAVE_API_KEY"] },
    ]);
    expect(presetVMs([], (name) => name === "BRAVE_API_KEY")[0]?.missingEnv).toEqual([]);
  });
});

describe("splitCommandLine", () => {
  it("splits like a simple shell", () => {
    expect(splitCommandLine("npx -y @scope/pkg .")).toEqual(["npx", "-y", "@scope/pkg", "."]);
    expect(splitCommandLine(`uvx 'my tool' "a \\"b\\"" c\\ d ""`)).toEqual(["uvx", "my tool", 'a "b"', "c d", ""]);
    expect(splitCommandLine("  ")).toEqual([]);
    expect(splitCommandLine("open 'quote")).toBeUndefined();
  });
});

describe("parsePastedServers", () => {
  it("accepts the shapes other clients document", () => {
    expect(parsePastedServers('{ "mcpServers": { "a": { "command": "x" } } }')).toEqual({
      ok: true,
      servers: [{ name: "a", entry: { command: "x" } }],
    });
    expect(parsePastedServers('{ "servers": { "b": { "url": "https://b" } } }')).toMatchObject({
      ok: true,
      servers: [{ name: "b" }],
    });
    expect(parsePastedServers('{ "c": { "command": "y", }, }')).toMatchObject({ ok: true, servers: [{ name: "c" }] });
    expect(parsePastedServers('{ "command": "z", "args": [] }')).toEqual({
      ok: true,
      entry: { command: "z", args: [] },
    });
  });

  it("explains what is wrong", () => {
    expect(parsePastedServers("nope")).toMatchObject({ ok: false, reason: "not-json" });
    expect(parsePastedServers("{}")).toMatchObject({ ok: false, reason: "no-servers" });
    expect(parsePastedServers('{ "bad name": { "command": "x" } }')).toEqual({
      ok: false,
      reason: "invalid-name",
      detail: "bad name",
    });
  });
});
