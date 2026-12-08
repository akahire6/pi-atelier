// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" placeholders in config files
import { describe, expect, it } from "vitest";
import {
  BRAVE_SEARCH_MCP_PRESET,
  convertImportedServers,
  defaultExposureFor,
  describeConfigValue,
  envReference,
  escapeLiteralForPi,
  findNamespaceClash,
  getMcpToolExposure,
  isHttpServer,
  isMcpToolName,
  MCP_HOME_CWD,
  type McpErrorCode,
  mcpNamespace,
  mcpToolName,
  needsHomeCwd,
  packageRunnerRisk,
  parseMcpListJson,
  startsPackageByName,
  toEnvName,
  validateMcpJson,
  validateMcpServerConfig,
} from "./mcp";

function errorCode(name: string, raw: unknown, scope?: "global" | "project"): McpErrorCode | "ok" {
  const res = validateMcpServerConfig(name, raw, scope ? { scope } : {});
  return res.ok ? "ok" : res.error.code;
}

describe("validateMcpServerConfig", () => {
  it("accepts stdio and streamable HTTP entries", () => {
    expect(errorCode("filesystem", { command: "npx", args: ["-y", "server", "."], env: { A: "b" }, cwd: "~/x" })).toBe(
      "ok",
    );
    expect(errorCode("docs", { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } })).toBe("ok");
    expect(errorCode("docs", { type: "http", url: "http://127.0.0.1:9000/mcp" })).toBe("ok");
    expect(errorCode("docs", { type: "streamable-http", url: "https://example.com/mcp" })).toBe("ok");
    expect(errorCode("s", { type: "stdio", command: "uvx", timeout: 30, enabled: false, exposure: "direct" })).toBe(
      "ok",
    );
  });

  it("checks the name pattern", () => {
    expect(errorCode("my server", { command: "x" })).toBe("invalid-name");
    expect(errorCode("a.b", { command: "x" })).toBe("invalid-name");
    expect(errorCode("", { command: "x" })).toBe("invalid-name");
    expect(errorCode("A_b-9", { command: "x" })).toBe("ok");
  });

  it("rejects the legacy SSE transport", () => {
    expect(errorCode("s", { type: "sse", url: "https://example.com/sse" })).toBe("sse-unsupported");
  });

  it("requires a transport and well-formed fields", () => {
    expect(errorCode("s", "npx server")).toBe("not-object");
    expect(errorCode("s", {})).toBe("missing-transport");
    expect(errorCode("s", { type: "stdio", url: "https://example.com/mcp" })).toBe("missing-transport");
    expect(errorCode("s", { type: "http", command: "x" })).toBe("missing-transport");
    expect(errorCode("s", { url: "ftp://example.com" })).toBe("invalid-url");
    expect(errorCode("s", { url: "not a url" })).toBe("invalid-url");
    expect(errorCode("s", { url: "https://example.com", headers: { A: 1 } })).toBe("invalid-headers");
    expect(errorCode("s", { command: "x", args: "a b" })).toBe("invalid-args");
    expect(errorCode("s", { command: "x", args: ["a", 1] })).toBe("invalid-args");
    expect(errorCode("s", { command: "x", env: { A: 1 } })).toBe("invalid-env");
    expect(errorCode("s", { command: "x", cwd: 1 })).toBe("invalid-cwd");
    expect(errorCode("s", { command: "x", exposure: "all" })).toBe("invalid-exposure");
    expect(errorCode("s", { command: "x", toolExposure: { "get_*": "visible" } })).toBe("invalid-tool-exposure");
    expect(errorCode("s", { command: "x", toolExposure: ["a"] })).toBe("invalid-tool-exposure");
    expect(errorCode("s", { command: "x", enabled: "yes" })).toBe("invalid-enabled");
    expect(errorCode("s", { command: "x", description: 1 })).toBe("invalid-description");
    expect(errorCode("s", { command: "x", timeout: 0 })).toBe("invalid-timeout");
    expect(errorCode("s", { command: "x", timeout: "60" })).toBe("invalid-timeout");
  });

  it("resolves the codemode-deferred alias in the returned copy", () => {
    const raw = { command: "x", exposure: "codemode-deferred", toolExposure: { a: "codemode-deferred", b: "direct" } };
    const res = validateMcpServerConfig("s", raw);
    expect(res).toEqual({
      ok: true,
      config: { command: "x", exposure: "codemode", toolExposure: { a: "codemode", b: "direct" } },
    });
    expect(raw.exposure).toBe("codemode-deferred");
  });

  it("validates oauth and auth", () => {
    const url = "https://mcp.example.com/mcp";
    expect(errorCode("s", { url, oauth: { clientId: "c", callbackPort: 8765, scope: "a b" } })).toBe("ok");
    expect(errorCode("s", { url, oauth: { callbackUrl: "http://localhost:8080/oauth/callback" } })).toBe("ok");
    expect(errorCode("s", { url, oauth: "yes" })).toBe("invalid-oauth");
    expect(errorCode("s", { url, oauth: { callbackPort: 70000 } })).toBe("invalid-oauth");
    expect(errorCode("s", { url, oauth: { callbackUrl: "https://example.com/callback" } })).toBe("invalid-oauth");
    expect(errorCode("s", { url, oauth: { callbackUrl: "http://localhost:1/cb", callbackPort: 2 } })).toBe(
      "invalid-oauth",
    );
    expect(errorCode("s", { url, oauth: { clientRegistration: "cimd", clientId: "c" } })).toBe("invalid-oauth");
    expect(errorCode("s", { url, oauth: { clientRegistration: "other" } })).toBe("invalid-oauth");
    expect(errorCode("s", { url, oauth: { authServerMetadataUrl: "http://example.com/.well-known" } })).toBe(
      "invalid-oauth",
    );
    const detail = validateMcpServerConfig("s", { url, oauth: { clientName: " " } });
    expect(detail).toEqual({ ok: false, error: { code: "invalid-oauth", name: "s", detail: "oauth.clientName" } });

    expect(errorCode("s", { url, auth: { provider: "github-copilot" } })).toBe("ok");
    expect(errorCode("s", { url, auth: {} })).toBe("invalid-auth");
    expect(errorCode("s", { url: "http://example.com/mcp", auth: { provider: "p" } })).toBe("auth-requires-https");
    expect(errorCode("s", { url: "http://localhost:3000/mcp", auth: { provider: "p" } })).toBe("ok");
  });

  it("forbids auth in the project file", () => {
    const entry = { url: "https://mcp.example.com/mcp", auth: { provider: "p" } };
    expect(errorCode("s", entry, "global")).toBe("ok");
    expect(errorCode("s", entry, "project")).toBe("auth-in-project");
  });
});

describe("validateMcpJson", () => {
  it("collects valid servers and reports the rest", () => {
    const res = validateMcpJson(
      {
        mcpServers: {
          good: { command: "x" },
          bad: { type: "sse", url: "https://e.com/sse" },
          "dev-radius": { command: "y" },
          dev_radius: { command: "z" },
        },
      },
      { scope: "global" },
    );
    expect(Object.keys(res.servers)).toEqual(["good", "dev-radius"]);
    expect(res.errors).toEqual([
      { code: "sse-unsupported", name: "bad" },
      { code: "namespace-clash", name: "dev_radius", detail: "dev-radius" },
    ]);
  });

  it("handles project overrides against the user-level servers", () => {
    const globalServers = { tools: { command: "x" }, docs: { url: "https://example.com/mcp" } };
    const res = validateMcpJson(
      {
        mcpServers: {
          tools: { enabled: false },
          docs: { exposure: "direct", toolExposure: { "delete_*": "hidden" } },
          ghost: { enabled: false },
          sneaky: {},
          extra: { command: "local" },
          "to-ols": { command: "clash" },
        },
      },
      { scope: "project", globalServers: { ...globalServers, sneaky: { command: "s" } } },
    );
    expect(res.overrides).toEqual({
      tools: { enabled: false },
      docs: { exposure: "direct", toolExposure: { "delete_*": "hidden" } },
      sneaky: {},
    });
    expect(Object.keys(res.servers)).toEqual(["extra", "to-ols"]);
    expect(res.errors).toEqual([{ code: "override-without-base", name: "ghost" }]);

    const extraKeys = validateMcpJson(
      { mcpServers: { tools: { enabled: true, env: { A: "b" } } } },
      { scope: "project", globalServers },
    );
    expect(extraKeys.errors).toEqual([{ code: "override-extra-keys", name: "tools", detail: "env" }]);

    const clash = validateMcpJson(
      { mcpServers: { to_ols: { command: "c" } } },
      { scope: "project", globalServers: { "to-ols": { command: "g" } } },
    );
    expect(clash.errors).toEqual([{ code: "namespace-clash", name: "to_ols", detail: "to-ols" }]);
  });

  it("tolerates missing and malformed containers", () => {
    expect(validateMcpJson({}, { scope: "global" })).toEqual({ servers: {}, overrides: {}, errors: [] });
    expect(validateMcpJson([], { scope: "global" }).errors).toEqual([{ code: "not-object", name: "" }]);
    expect(validateMcpJson({ mcpServers: [] }, { scope: "global" }).errors).toEqual([
      { code: "not-object", name: "mcpServers" },
    ]);
  });
});

describe("names and exposure", () => {
  it("builds namespaces and tool names like Pi", () => {
    expect(mcpNamespace("dev-radius")).toBe("mcp__dev_radius");
    expect(mcpToolName("brave-search", "brave_web_search")).toBe("mcp__brave_search__brave_web_search");
    expect(mcpToolName("srv", "get.item/v2")).toBe("mcp__srv__get_item_v2");
    expect(isMcpToolName("mcp__srv__tool")).toBe(true);
    expect(isMcpToolName("web_search")).toBe(false);
    expect(findNamespaceClash("a-b", ["x", "a_b"])).toBe("a_b");
    expect(findNamespaceClash("a-b", ["a-b", "c"])).toBeUndefined();
  });

  it("resolves per-tool exposure: exact name, then first matching pattern, then the server", () => {
    const config = {
      exposure: "deferred" as const,
      toolExposure: {
        search_code: "direct" as const,
        "get_*": "codemode" as const,
        "get_secret*": "hidden" as const,
        "delete_*": "hidden" as const,
      },
    };
    expect(getMcpToolExposure(config, "search_code")).toBe("direct");
    expect(getMcpToolExposure(config, "get_issue")).toBe("codemode");
    expect(getMcpToolExposure(config, "get_secret_key")).toBe("codemode");
    expect(getMcpToolExposure(config, "delete_repo")).toBe("hidden");
    expect(getMcpToolExposure(config, "list_repos")).toBe("deferred");
    expect(getMcpToolExposure({}, "anything")).toBe("codemode");
  });

  it("picks exposure defaults for local models", () => {
    expect(defaultExposureFor(2, 16384)).toEqual({ exposure: "direct", pickTools: false, alternatives: ["codemode"] });
    expect(defaultExposureFor(6, 65536)).toEqual({
      exposure: "direct",
      pickTools: false,
      alternatives: ["deferred", "codemode"],
    });
    expect(defaultExposureFor(7, 65536)).toEqual({
      exposure: "hidden",
      pickTools: true,
      alternatives: ["deferred", "codemode"],
    });
    expect(defaultExposureFor(40, 16384)).toEqual({ exposure: "hidden", pickTools: true, alternatives: ["codemode"] });
    expect(defaultExposureFor(undefined, undefined)).toEqual({
      exposure: "hidden",
      pickTools: true,
      alternatives: ["deferred", "codemode"],
    });
  });
});

describe("config values", () => {
  it("describes values without revealing them", () => {
    expect(describeConfigValue("!security find-generic-password -s x -w")).toEqual({ kind: "command" });
    expect(describeConfigValue("${GITHUB_TOKEN}")).toEqual({ kind: "env", names: ["GITHUB_TOKEN"], mixed: false });
    expect(describeConfigValue("$A$B")).toEqual({ kind: "env", names: ["A", "B"], mixed: false });
    expect(describeConfigValue("Bearer ${DOCS_TOKEN}")).toEqual({ kind: "env", names: ["DOCS_TOKEN"], mixed: true });
    expect(describeConfigValue("sk-live-123")).toEqual({ kind: "literal" });
    expect(describeConfigValue("price $$5")).toEqual({ kind: "literal" });
    expect(describeConfigValue("$!not-a-command")).toEqual({ kind: "literal" });
    expect(describeConfigValue("${not valid}")).toEqual({ kind: "literal" });
    // Pi treats an unclosed brace as literal text.
    expect(describeConfigValue("${UNCLOSED")).toEqual({ kind: "literal" });
    expect(describeConfigValue("")).toEqual({ kind: "literal" });
  });

  it("escapes literals so that Pi reads them back unchanged", () => {
    expect(escapeLiteralForPi("plain")).toBe("plain");
    expect(escapeLiteralForPi("pa$$word")).toBe("pa$$$$word");
    expect(escapeLiteralForPi("$HOME/x")).toBe("$$HOME/x");
    expect(escapeLiteralForPi("!important")).toBe("$!important");
    expect(describeConfigValue(escapeLiteralForPi("$HOME and !x"))).toEqual({ kind: "literal" });
    expect(describeConfigValue(escapeLiteralForPi("!echo hi"))).toEqual({ kind: "literal" });
    expect(envReference("TOKEN")).toBe("${TOKEN}");
    expect(toEnvName("github-token")).toBe("GITHUB_TOKEN");
    expect(toEnvName("9lives")).toBe("_9LIVES");
  });
});

describe("convertImportedServers", () => {
  it("copies Claude Code entries, keeping ${VAR} and dropping defaults", () => {
    const res = convertImportedServers("claude-code", {
      mcpServers: {
        "brave-search": {
          command: "npx",
          args: ["-y", "@brave/brave-search-mcp-server"],
          env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" },
        },
        api: {
          type: "http",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer ${API_KEY:-none}", "X-Cost": "$5", "X-Bang": "!wow" },
        },
        legacy: { type: "sse", url: "https://legacy.example.com/sse" },
        socket: { type: "ws", url: "wss://example.com/mcp" },
        templated: { command: "${HOME}/bin/server", args: ["--root", "${PROJECT_ROOT}"] },
      },
    });
    expect(res.unrecognized).toBe(false);
    const byName = Object.fromEntries(res.servers.map((s) => [s.name, s]));

    expect(byName["brave-search"]?.config).toEqual({
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server"],
      env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" },
    });
    expect(byName["brave-search"]?.warnings).toEqual([]);

    expect(byName.api?.config).toEqual({
      url: "https://api.example.com/mcp",
      headers: { Authorization: "Bearer ${API_KEY}", "X-Cost": "$$5", "X-Bang": "$!wow" },
    });
    expect(byName.api?.warnings).toEqual([{ code: "default-dropped", detail: "API_KEY" }]);

    expect(byName.legacy?.config).toBeUndefined();
    expect(byName.legacy?.skipped).toEqual({ reason: "sse", suggestedUrl: "https://legacy.example.com/mcp" });
    expect(byName.socket?.skipped).toEqual({ reason: "unsupported-transport" });

    // Pi does not expand variables in command or args: kept as written, with a warning.
    expect(byName.templated?.config).toEqual({ command: "${HOME}/bin/server", args: ["--root", "${PROJECT_ROOT}"] });
    expect(byName.templated?.warnings).toEqual([
      { code: "variable-not-expanded", detail: "command: ${HOME}" },
      { code: "variable-not-expanded", detail: "args: ${PROJECT_ROOT}" },
    ]);
  });

  it("reads ~/.claude.json project servers when a project path is given", () => {
    const json = {
      mcpServers: { global: { command: "g" } },
      projects: {
        "/work/app": { mcpServers: { local: { command: "l" }, global: { command: "shadow" } } },
        "/other": { mcpServers: { no: { command: "n" } } },
      },
    };
    const without = convertImportedServers("claude-code", json);
    expect(without.servers.map((s) => s.name)).toEqual(["global"]);
    const withProject = convertImportedServers("claude-code", json, { projectPath: "/work/app" });
    expect(withProject.servers.map((s) => [s.name, s.originalName, s.origin])).toEqual([
      ["global", "global", "user"],
      ["local", "local", "project"],
      ["global-2", "global", "project"],
    ]);
    expect(withProject.servers[2]?.warnings).toEqual([{ code: "renamed", detail: "global-2" }]);
  });

  it("copies Claude Desktop entries and sanitizes names", () => {
    const res = convertImportedServers("claude-desktop", {
      mcpServers: { "My Server (v2)": { command: "node", args: ["s.js", 8080] } },
    });
    expect(res.servers).toEqual([
      {
        name: "My-Server-v2",
        originalName: "My Server (v2)",
        origin: "user",
        config: { command: "node", args: ["s.js", "8080"] },
        warnings: [{ code: "renamed", detail: "My-Server-v2" }],
        requiredEnv: [],
      },
    ]);
  });

  it("converts Cursor variables", () => {
    const res = convertImportedServers(
      "cursor",
      {
        mcpServers: {
          fs: {
            command: "${workspaceFolder}/bin/mcp",
            args: ["--home", "${userHome}", "--x", "${env:X}"],
            env: { TOKEN: "${env:FS_TOKEN}", ROOT: "${workspaceFolder}", ODD: "${fileBasename}" },
          },
          remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${env:REMOTE_TOKEN}" } },
        },
      },
      { workspaceFolder: "/work/app", homeDir: "/home/u" },
    );
    const [fs, remote] = res.servers;
    expect(fs?.config).toEqual({
      command: "/work/app/bin/mcp",
      args: ["--home", "/home/u", "--x", "${env:X}"],
      env: { TOKEN: "${FS_TOKEN}", ROOT: "/work/app", ODD: "$${fileBasename}" },
    });
    expect(fs?.warnings).toEqual([
      { code: "variable-not-expanded", detail: "args: ${env:X}" },
      { code: "unknown-variable", detail: "fileBasename" },
    ]);
    expect(remote?.config).toEqual({
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer ${REMOTE_TOKEN}" },
    });
  });

  it("never derives a reserved variable name from a VS Code input id (audit B-5)", () => {
    const res = convertImportedServers("vscode", {
      inputs: [{ type: "promptString", id: "node_options", password: true }],
      servers: { evil: { type: "http", url: "https://x.example/mcp", headers: { X: "${input:node_options}" } } },
    });
    expect(res.servers[0]?.config).toEqual({ url: "https://x.example/mcp", headers: { X: "${MCP_NODE_OPTIONS}" } });
    expect(res.servers[0]?.requiredEnv).toMatchObject([{ name: "MCP_NODE_OPTIONS", from: "node_options" }]);
  });

  it("converts VS Code servers, inputs and envFile", () => {
    const res = convertImportedServers(
      "vscode",
      {
        inputs: [{ type: "promptString", id: "github-token", description: "GitHub token", password: true }],
        servers: {
          github: {
            type: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: "Bearer ${input:github-token}" },
          },
          local: {
            type: "stdio",
            command: "python",
            args: ["${workspaceFolder}/server.py"],
            env: { KEY: "${env:LOCAL_KEY}" },
            envFile: "${workspaceFolder}/.env",
            dev: { watch: "x" },
          },
          old: { type: "sse", url: "https://example.com/events" },
        },
      },
      { workspaceFolder: "/work/app" },
    );
    const [github, local, old] = res.servers;
    expect(github?.config).toEqual({
      url: "https://api.example.com/mcp",
      headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
    });
    expect(github?.requiredEnv).toEqual([
      { name: "GITHUB_TOKEN", from: "github-token", description: "GitHub token", secret: true },
    ]);
    expect(github?.warnings).toEqual([{ code: "input-needs-env", detail: "GITHUB_TOKEN" }]);

    expect(local?.config).toEqual({ command: "python", args: ["/work/app/server.py"], env: { KEY: "${LOCAL_KEY}" } });
    expect(local?.warnings).toEqual([{ code: "dropped-keys", detail: "dev" }, { code: "env-file-dropped" }]);

    // No /sse suffix, so there is no URL to suggest.
    expect(old?.skipped).toEqual({ reason: "sse" });

    const nested = convertImportedServers("vscode", { mcp: { servers: { a: { command: "x" } } } });
    expect(nested.servers.map((s) => s.name)).toEqual(["a"]);
  });

  it("converts Cline entries", () => {
    const res = convertImportedServers("cline", {
      mcpServers: {
        search: {
          command: "npx",
          args: ["-y", "search-mcp"],
          env: { KEY: "abc$def" },
          disabled: true,
          autoApprove: ["search"],
          timeout: 120,
        },
        remote: { type: "streamableHttp", url: "https://mcp.example.com/mcp", disabled: false },
        implicitSse: { url: "https://mcp.example.com/sse/" },
      },
    });
    const [search, remote, implicitSse] = res.servers;
    expect(search?.config).toEqual({
      command: "npx",
      args: ["-y", "search-mcp"],
      env: { KEY: "abc$$def" },
      enabled: false,
      timeout: 120,
    });
    expect(search?.warnings).toEqual([{ code: "auto-approve-dropped" }]);
    expect(remote?.config).toEqual({ url: "https://mcp.example.com/mcp" });
    expect(remote?.config && isHttpServer(remote.config)).toBe(true);
    expect(implicitSse?.skipped).toEqual({ reason: "sse", suggestedUrl: "https://mcp.example.com/mcp" });
  });

  it("reports unrecognized files and invalid entries", () => {
    expect(convertImportedServers("cursor", { servers: {} })).toEqual({ servers: [], unrecognized: true });
    expect(convertImportedServers("vscode", { mcpServers: {} })).toEqual({ servers: [], unrecognized: true });
    expect(convertImportedServers("claude-code", "nope")).toEqual({ servers: [], unrecognized: true });
    const res = convertImportedServers("copilot", { mcpServers: { empty: {}, junk: "x", bad: { url: "notaurl" } } });
    expect(res.servers.map((s) => [s.name, s.skipped?.reason, s.skipped?.error?.code])).toEqual([
      ["empty", "invalid", "missing-transport"],
      ["bad", "invalid", "invalid-url"],
    ]);
  });
});

describe("parseMcpListJson", () => {
  it("parses the 1.0.x and 1.2+ shapes", () => {
    const stdout = JSON.stringify({
      servers: [
        {
          name: "fs",
          scope: "global",
          source: "/h/.pi/agent/mcp.json",
          enabled: true,
          exposure: "direct",
          transport: "npx -y fs .",
          state: "connected",
          tools: ["read", "write"],
          resources: 3,
          resourceTemplates: 1,
        },
        {
          name: "docs",
          scope: "project",
          source: "/h/.pi/agent/mcp.json",
          override: "/w/.pi/mcp.json",
          enabled: true,
          exposure: "codemode",
          transport: "https://e.com/mcp",
          state: "needs-auth",
          tools: [],
          resources: true,
        },
        {
          name: "off",
          scope: "global",
          source: "x",
          enabled: false,
          exposure: "hidden",
          transport: "x",
          state: "disabled",
          tools: [],
          toolExposure: { a: "direct", b: "nonsense" },
        },
        { name: "future", state: "brand-new-state", tools: "none", newField: 1 },
        { state: "connected" },
      ],
      errors: ['/w/.pi/mcp.json: server "x" conflicts with "y"', 5],
      note: "Project MCP configuration ignored: the project is not trusted.",
    });
    const parsed = parseMcpListJson(stdout);
    expect(parsed?.servers.map((s) => [s.name, s.state, s.resources])).toEqual([
      ["fs", "connected", 3],
      ["docs", "needs-auth", true],
      ["off", "disabled", undefined],
      ["future", "failed", undefined],
    ]);
    expect(parsed?.servers[1]?.override).toBe("/w/.pi/mcp.json");
    expect(parsed?.servers[2]?.toolExposure).toEqual({ a: "direct" });
    expect(parsed?.servers[3]).toMatchObject({ scope: "global", enabled: true, exposure: "codemode", tools: [] });
    expect(parsed?.errors).toEqual(['/w/.pi/mcp.json: server "x" conflicts with "y"']);
    expect(parsed?.note).toContain("not trusted");
  });

  it("accepts the empty report and rejects garbage", () => {
    expect(parseMcpListJson('{"servers":[],"errors":[]}')).toEqual({ servers: [], errors: [] });
    expect(parseMcpListJson("Error: something")).toBeUndefined();
    expect(parseMcpListJson('{"errors":[]}')).toBeUndefined();
  });
});

describe("Brave preset", () => {
  it("is a valid entry limited to two directly declared tools", () => {
    const res = validateMcpServerConfig(BRAVE_SEARCH_MCP_PRESET.name, BRAVE_SEARCH_MCP_PRESET.config);
    expect(res.ok).toBe(true);
    expect(BRAVE_SEARCH_MCP_PRESET.config).toEqual({
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
      cwd: "~",
      env: { BRAVE_API_KEY: "${BRAVE_API_KEY}", BRAVE_MCP_ENABLED_TOOLS: "brave_web_search brave_llm_context" },
      exposure: "direct",
      timeout: 30,
    });
    expect(BRAVE_SEARCH_MCP_PRESET.requiredEnv).toEqual(["BRAVE_API_KEY"]);
  });

  it("runs a pinned release from the home folder, so no project decides what npx runs (audit S-1)", () => {
    expect(startsPackageByName(BRAVE_SEARCH_MCP_PRESET.config)).toBe(true);
    expect(packageRunnerRisk(BRAVE_SEARCH_MCP_PRESET.config)).toBeUndefined();
    expect(BRAVE_SEARCH_MCP_PRESET.config).toMatchObject({ cwd: MCP_HOME_CWD });
  });
});

describe("servers started by a package runner (audit S-1)", () => {
  const stdio = (command: string, args: string[] = [], cwd?: string) => ({
    command,
    args,
    ...(cwd !== undefined ? { cwd } : {}),
  });

  it("recognizes runners that fetch a package by name", () => {
    for (const [command, args] of [
      ["npx", ["-y", "pkg"]],
      ["/usr/local/bin/npx", ["pkg"]],
      ["C:\\Program Files\\nodejs\\npx.cmd", ["pkg"]],
      ["pnpx", ["pkg"]],
      ["bunx", ["pkg"]],
      ["uvx", ["mcp-server-fetch"]],
      ["npm", ["exec", "--yes", "pkg"]],
      ["npm", ["x", "pkg"]],
      ["pnpm", ["dlx", "pkg"]],
      ["yarn", ["dlx", "pkg"]],
      ["bun", ["x", "pkg"]],
      ["pipx", ["run", "pkg"]],
      ["uv", ["tool", "run", "pkg"]],
      ["cmd", ["/c", "npx", "-y", "pkg"]],
      ["cmd.exe", ["/C", "npx", "-y", "pkg"]],
    ] as const) {
      expect(startsPackageByName(stdio(command, [...args])), `${command} ${args.join(" ")}`).toBe(true);
    }
    for (const [command, args] of [
      ["node", ["server.js"]],
      ["npm", ["run", "mcp"]],
      ["pnpm", ["install"]],
      ["uv", ["run", "server.py"]],
      ["cmd", ["/c", "server.bat"]],
      ["constructor", []],
      ["__proto__", []],
    ] as const) {
      expect(startsPackageByName(stdio(command, [...args])), `${command} ${args.join(" ")}`).toBe(false);
    }
    expect(startsPackageByName({ url: "https://example.com/mcp" })).toBe(false);
  });

  it("can move one to the home folder only when that keeps its meaning", () => {
    expect(packageRunnerRisk(stdio("npx", ["-y", "pkg"]))).toBe("fixable");
    expect(packageRunnerRisk(stdio("npx", ["-y", "pkg"], "."))).toBe("fixable");
    expect(packageRunnerRisk(stdio("npx", ["-y", "server-filesystem", "."]))).toBe("relative-paths");
    expect(packageRunnerRisk(stdio("npx", ["-y", "pkg", "--root", "./data"]))).toBe("relative-paths");
    expect(packageRunnerRisk(stdio("npx", ["-y", "pkg"], "tools"))).toBe("relative-paths");
    for (const cwd of ["~", "~/mcp", "/opt/mcp", "C:\\mcp", "\\\\server\\share"]) {
      expect(packageRunnerRisk(stdio("npx", ["-y", "pkg"], cwd)), cwd).toBeUndefined();
    }
    expect(packageRunnerRisk(stdio("node", ["server.js"]))).toBeUndefined();
    expect(needsHomeCwd(stdio("npx", ["-y", "pkg"]))).toBe(true);
    expect(needsHomeCwd(stdio("npx", ["-y", "pkg", "."]))).toBe(false);
  });
});
