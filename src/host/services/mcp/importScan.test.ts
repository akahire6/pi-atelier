// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" references in config files
// Import scanners against fixture files in a temp "home" and workspace. Never the real home.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findEquivalentServer,
  importLocations,
  mentionsFolder,
  parseLenientJson,
  REDACTED_VALUE,
  reconvertWithUrlOverrides,
  redactUrl,
  scanImportCandidates,
  toCandidateVM,
} from "./importScan";

let root: string;
let home: string;
let ws: string;

function put(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-mcp-import-")));
  home = path.join(root, "home");
  ws = path.join(root, "work");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const env = () => ({ homeDir: home, workspaceFolder: ws, platform: "darwin" as const });
/** A path below the temp root with `/` separators, as the expectations are written (`\` on Windows otherwise). */
const rel = (file: string) => path.relative(root, file).split(path.sep).join("/");

describe("importLocations", () => {
  it("lists each client's files for the platform", () => {
    const mac = importLocations(env()).map((l) => `${l.source} ${rel(l.path)}`);
    expect(mac).toEqual([
      "claude-code home/.claude.json",
      "claude-code work/.mcp.json",
      "claude-desktop home/Library/Application Support/Claude/claude_desktop_config.json",
      "cursor home/.cursor/mcp.json",
      "cursor work/.cursor/mcp.json",
      "vscode work/.vscode/mcp.json",
      "vscode home/Library/Application Support/Code/User/mcp.json",
      "vscode home/Library/Application Support/Code/User/settings.json",
      "copilot home/.copilot/mcp-config.json",
      "cline home/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    ]);
    const linux = importLocations({ homeDir: home, platform: "linux" }).map((l) => rel(l.path));
    expect(linux).toContain("home/.config/Claude/claude_desktop_config.json");
    expect(linux).not.toContain("work/.mcp.json");
    const win = importLocations({ homeDir: home, platform: "win32", appData: path.join(root, "AppData") });
    expect(win.find((l) => l.source === "claude-desktop")?.path).toBe(
      path.join(root, "AppData", "Claude", "claude_desktop_config.json"),
    );
    const custom = importLocations({ ...env(), vscodeUserDir: path.join(root, "Insiders", "User") });
    expect(custom.filter((l) => l.source === "vscode").map((l) => rel(l.path))).toContain("Insiders/User/mcp.json");
  });
});

describe("scanImportCandidates", () => {
  it("finds nothing in an empty home", () => {
    expect(scanImportCandidates(env())).toEqual([]);
  });

  it("reads Claude Code: top level and the current project of ~/.claude.json, plus .mcp.json", () => {
    put(path.join(home, ".claude.json"), {
      numStartups: 4,
      mcpServers: {
        "brave-search": {
          command: "npx",
          args: ["-y", "@brave/brave-search-mcp-server"],
          env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" },
        },
      },
      projects: {
        [ws]: { mcpServers: { local: { type: "stdio", command: "node", args: ["tool.js"] } } },
        "/elsewhere": { mcpServers: { other: { command: "x" } } },
      },
    });
    put(path.join(ws, ".mcp.json"), {
      mcpServers: {
        docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer ${DOCS:-none}" } },
      },
    });
    const found = scanImportCandidates(env());
    expect(found.map((c) => [c.source, rel(c.path), c.servers.map((s) => `${s.name}:${s.origin}`)])).toEqual([
      ["claude-code", "home/.claude.json", ["brave-search:user", "local:project"]],
      ["claude-code", "work/.mcp.json", ["docs:user"]],
    ]);
    const docs = found[1]?.servers[0];
    expect(docs?.config).toEqual({ url: "https://docs.example/mcp", headers: { Authorization: "Bearer ${DOCS}" } });
    expect(docs?.warnings).toEqual([{ code: "default-dropped", detail: "DOCS" }]);
  });

  it("reads Claude Desktop and Copilot, and skips SSE with a suggestion", () => {
    put(path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), {
      mcpServers: {
        price$: { command: "uvx", args: ["tool"], env: { TOKEN: "abc$def" } },
        old: { type: "sse", url: "https://x.example/sse" },
      },
    });
    put(path.join(home, ".copilot", "mcp-config.json"), {
      mcpServers: { gh: { type: "http", url: "https://api.githubcopilot.com/mcp/" } },
    });
    const [desktop, copilot] = scanImportCandidates(env());
    expect(desktop?.source).toBe("claude-desktop");
    expect(desktop?.servers[0]).toMatchObject({
      name: "price",
      originalName: "price$",
      config: { env: { TOKEN: "abc$$def" } },
    });
    expect(desktop?.servers[1]).toMatchObject({
      name: "old",
      skipped: { reason: "sse", suggestedUrl: "https://x.example/mcp" },
    });
    expect(copilot?.servers[0]?.config).toEqual({ url: "https://api.githubcopilot.com/mcp/" });
  });

  it("reads Cursor with workspace variables", () => {
    put(path.join(ws, ".cursor", "mcp.json"), {
      mcpServers: {
        fs: { command: "npx", args: ["-y", "server-fs", "${workspaceFolder}/src"], env: { KEY: "${env:FS_KEY}" } },
      },
    });
    const [cursor] = scanImportCandidates(env());
    expect(cursor?.servers[0]?.config).toEqual({
      command: "npx",
      args: ["-y", "server-fs", `${ws}/src`],
      env: { KEY: "${FS_KEY}" },
    });
  });

  it("reads VS Code files with comments, inputs and the settings.json mcp key", () => {
    put(
      path.join(ws, ".vscode", "mcp.json"),
      `{
  // VS Code allows comments
  "inputs": [{ "id": "gh-token", "type": "promptString", "description": "GitHub token", "password": true }],
  "servers": {
    "github": { "type": "http", "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer \${input:gh-token}" } },
  },
}`,
    );
    put(
      path.join(home, "Library", "Application Support", "Code", "User", "settings.json"),
      `{ "editor.fontSize": 13, "mcp": { "servers": { "time": { "command": "uvx", "args": ["mcp-server-time"], "envFile": ".env" } } } }`,
    );
    const found = scanImportCandidates(env());
    expect(found.map((c) => path.basename(c.path))).toEqual(["mcp.json", "settings.json"]);
    const github = found[0]?.servers[0];
    expect(github?.config).toEqual({
      url: "https://api.githubcopilot.com/mcp/",
      headers: { Authorization: "Bearer ${GH_TOKEN}" },
    });
    expect(github?.requiredEnv).toEqual([
      { name: "GH_TOKEN", from: "gh-token", description: "GitHub token", secret: true },
    ]);
    expect(found[1]?.servers[0]?.warnings).toEqual(expect.arrayContaining([{ code: "env-file-dropped" }]));
  });

  it("reads Cline: disabled, autoApprove, URL without type is SSE", () => {
    put(
      path.join(
        home,
        "Library",
        "Application Support",
        "Code",
        "User",
        "globalStorage",
        "saoudrizwan.claude-dev",
        "settings",
        "cline_mcp_settings.json",
      ),
      {
        mcpServers: {
          weather: { command: "node", args: ["w.js"], disabled: true, autoApprove: ["get"], timeout: 120 },
          remote: { url: "https://r.example/sse" },
          streamable: { type: "streamableHttp", url: "https://s.example/mcp" },
        },
      },
    );
    const [cline] = scanImportCandidates(env());
    expect(cline?.servers.map((s) => [s.name, s.config ?? s.skipped])).toEqual([
      ["weather", { command: "node", enabled: false, timeout: 120, args: ["w.js"] }],
      ["remote", { reason: "sse", suggestedUrl: "https://r.example/mcp" }],
      ["streamable", { url: "https://s.example/mcp" }],
    ]);
    expect(cline?.servers[0]?.warnings).toEqual(expect.arrayContaining([{ code: "auto-approve-dropped" }]));
  });

  it("ignores unreadable files and files without servers", () => {
    put(path.join(home, ".cursor", "mcp.json"), "{ not json");
    put(path.join(home, ".copilot", "mcp-config.json"), { something: "else" });
    expect(scanImportCandidates(env())).toEqual([]);
  });
});

describe("what the settings webview gets", () => {
  it("redacts env and header values, credentials in URLs and arguments, and keeps variable references", () => {
    put(path.join(home, ".claude.json"), {
      mcpServers: {
        gh: {
          command: "npx",
          args: ["-y", "gh-mcp", "--token", "ghp_ArgSecret111", "--api-key=argsecret222", "--port", "3000"],
          env: { GITHUB_TOKEN: "ghp_EnvSecret333", HOME_DIR: "${HOME}", MIXED: "Bearer ${TOKEN}" },
        },
        remote: {
          type: "http",
          url: "https://user:pw444@mcp.example.com/mcp?key=urlsecret555&v=1",
          headers: { Authorization: "Bearer sk-HeaderSecret666", "X-Ref": "${API_KEY}" },
        },
        legacy: { type: "sse", url: "https://mcp.example.com/sse?token=ssesecret777" },
      },
    });
    const [candidate] = scanImportCandidates({ homeDir: home, platform: "linux" });
    if (!candidate) throw new Error("nothing found");
    const vm = toCandidateVM(candidate);
    const json = JSON.stringify(vm);
    for (const secret of [
      "ArgSecret111",
      "argsecret222",
      "EnvSecret333",
      "pw444",
      "urlsecret555",
      "HeaderSecret666",
      "ssesecret777",
    ]) {
      expect(json, secret).not.toContain(secret);
    }
    const gh = vm.servers.find((s) => s.name === "gh")?.config as unknown as Record<string, unknown>;
    expect(gh.args).toEqual([
      "-y",
      "gh-mcp",
      "--token",
      REDACTED_VALUE,
      `--api-key=${REDACTED_VALUE}`,
      "--port",
      "3000",
    ]);
    expect(gh.env).toEqual({ GITHUB_TOKEN: REDACTED_VALUE, HOME_DIR: "${HOME}", MIXED: REDACTED_VALUE });
    const remote = vm.servers.find((s) => s.name === "remote")?.config as unknown as Record<string, unknown>;
    expect(remote.headers).toEqual({ Authorization: REDACTED_VALUE, "X-Ref": "${API_KEY}" });
    // The host keeps the real entries for the import itself.
    expect(JSON.stringify(candidate.servers)).toContain("ghp_EnvSecret333");
  });

  it("redacts URL credentials and query values only", () => {
    expect(redactUrl("https://a:b@h.example/p?x=1&y=2#f")).toBe(
      "https://redacted:redacted@h.example/p?x=redacted&y=redacted#f",
    );
    expect(redactUrl("https://h.example/mcp")).toBe("https://h.example/mcp");
  });
});

describe("reconvertWithUrlOverrides", () => {
  it("imports an SSE server through its streamable-HTTP URL, keeping its headers", () => {
    put(path.join(home, ".copilot", "mcp-config.json"), {
      mcpServers: { old: { type: "sse", url: "https://x.example/sse", headers: { "X-Key": "${KEY}" } } },
    });
    const [candidate] = scanImportCandidates(env());
    if (!candidate) throw new Error("no candidate");
    const servers = reconvertWithUrlOverrides(candidate, { old: "https://x.example/mcp" });
    expect(servers[0]?.config).toEqual({ url: "https://x.example/mcp", headers: { "X-Key": "${KEY}" } });
    // The cached source is not modified.
    expect(candidate.servers[0]?.skipped?.reason).toBe("sse");
  });
});

describe("helpers", () => {
  it("finds an equivalent configured server", () => {
    const existing = [
      { name: "a", config: { url: "https://a.example/mcp/" } },
      { name: "b", config: { command: "npx", args: ["-y", "pkg"] } },
    ];
    expect(findEquivalentServer({ url: "https://a.example/mcp" }, existing)).toBe("a");
    expect(findEquivalentServer({ command: "npx", args: ["-y", "pkg"], env: { X: "1" } }, existing)).toBe("b");
    expect(findEquivalentServer({ command: "npx", args: ["-y", "other"] }, existing)).toBeUndefined();
  });

  it("parses lenient JSON", () => {
    expect(parseLenientJson('{ "a": 1, // c\n }')).toEqual({ a: 1 });
    expect(parseLenientJson("{{")).toBeUndefined();
  });
});

describe("mentionsFolder (workspace paths in a user-level server)", () => {
  it("finds Windows paths, whatever the separators and case", () => {
    const folder = "C:\\Users\\me\\repo";
    for (const config of [
      { command: "C:\\Users\\me\\repo\\tools\\server.exe" },
      { command: "node", args: ["c:/users/ME/repo/server.js"] },
      { command: "node", args: ["--root=C:\\Users\\me\\repo"] },
      { command: "x", cwd: "C:\\Users\\me\\Repo" },
      { command: "x", env: { DATA: "C:\\Users\\me\\repo\\data" } },
      { url: "file:///C:/Users/me/repo/x" },
      { command: "node", args: ["C:\\Users\\me\\other\\..\\repo\\server.js"] },
    ]) {
      expect(mentionsFolder(config, folder, "win32"), JSON.stringify(config)).toBe(true);
    }
    expect(mentionsFolder({ command: "C:\\Users\\me\\repo2\\server.exe" }, folder, "win32")).toBe(false);
    expect(mentionsFolder({ command: "npx", args: ["-y", "pkg"] }, folder, "win32")).toBe(false);
  });

  it("finds POSIX paths, and tells a folder from a sibling with the same prefix", () => {
    expect(mentionsFolder({ command: "/work/repo/bin/x" }, "/work/repo", "linux")).toBe(true);
    expect(mentionsFolder({ command: "x", args: ["/work/other/../repo"] }, "/work/repo/", "linux")).toBe(true);
    expect(mentionsFolder({ command: "/work/repo-old/x" }, "/work/repo", "linux")).toBe(false);
    expect(mentionsFolder({ command: "/WORK/REPO/x" }, "/work/repo", "linux")).toBe(false);
    expect(mentionsFolder({ command: "/WORK/REPO/x" }, "/work/repo", "darwin")).toBe(true);
  });
});
