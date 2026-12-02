// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" references in config files
// Golden tests: every MCP edit kind applied to a hand-formatted file with the shared minimal-edit editor.
import { describe, expect, it } from "vitest";
import {
  diffEdits,
  draftToEntry,
  type EditContext,
  proposeAddServers,
  proposeRemoveServer,
  proposeServerSettings,
  proposeUpdateServer,
} from "./edits";
import { createMcpConfigIo } from "./io";
import { type McpFileView, parseMcpFile } from "./read";

const io = createMcpConfigIo({ backupDir: "/unused" });
let ids = 0;
const ctx: EditContext = { edit: io.edit, now: () => 1_000, newId: () => `p${++ids}` };

const USER_TEXT = `{
  "$schema": "https://example.com/mcp.schema.json",
  "protocol": "2025-11-25",
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer \${GITHUB_TOKEN}" },
      "x-custom": 1
    },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    }
  },
  "autoEnableCodemode": false
}
`;

function file(text: string | undefined, kind: "mcp.json" | "project-mcp.json" = "mcp.json"): McpFileView {
  const path = kind === "mcp.json" ? "/agent/mcp.json" : "/work/.pi/mcp.json";
  return parseMcpFile(
    kind,
    text === undefined ? { path, exists: false, text: "", hash: null } : { path, exists: true, text, hash: "base" },
  );
}

function textOf(outcome: ReturnType<typeof proposeAddServers>): string {
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  return outcome.proposal.after;
}

describe("add", () => {
  it("appends an entry without touching the rest", () => {
    const entry = draftToEntry(
      {
        name: "notes",
        scope: "global",
        transport: "stdio",
        command: "node",
        args: ["server.mjs"],
        env: { KEY: "${NOTES_KEY}" },
      },
      undefined,
      { defaultExposure: "hidden" },
    );
    const outcome = proposeAddServers(file(USER_TEXT), [{ name: "notes", entry }], { kind: "add-mcp-server" }, ctx);
    expect(textOf(outcome)).toBe(`{
  "$schema": "https://example.com/mcp.schema.json",
  "protocol": "2025-11-25",
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer \${GITHUB_TOKEN}" },
      "x-custom": 1
    },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    },
    "notes": {
      "command": "node",
      "args": [
        "server.mjs"
      ],
      "env": {
        "KEY": "\${NOTES_KEY}"
      },
      "exposure": "hidden"
    }
  },
  "autoEnableCodemode": false
}
`);
    if (!outcome.ok) throw new Error();
    expect(outcome.proposal).toMatchObject({
      kind: "add-mcp-server",
      baseHash: "base",
      before: USER_TEXT,
      target: { kind: "mcp.json", path: "/agent/mcp.json", scope: "user", exists: true },
      summary: [{ code: "mcp-server-added", params: { name: "notes" } }],
      affectsCli: true,
      followUp: ["reload-session"],
    });
  });

  it("creates a missing file as two-space JSON", () => {
    const outcome = proposeAddServers(
      file(undefined),
      [{ name: "a", entry: { url: "https://a.example/mcp", exposure: "hidden" } }],
      { kind: "add-mcp-server" },
      ctx,
    );
    expect(textOf(outcome)).toBe(`{
  "mcpServers": {
    "a": {
      "url": "https://a.example/mcp",
      "exposure": "hidden"
    }
  }
}
`);
    if (!outcome.ok) throw new Error();
    expect(outcome.proposal.baseHash).toBeNull();
    expect(outcome.proposal.summary[0]).toEqual({ code: "file-created", params: { path: "/agent/mcp.json" } });
  });

  it("validates before proposing", () => {
    const add = (name: string, entry: Record<string, unknown>) =>
      proposeAddServers(file(USER_TEXT), [{ name, entry }], { kind: "add-mcp-server" }, ctx);
    expect(add("bad name", { command: "x" })).toMatchObject({
      ok: false,
      error: { kind: "validation", error: { code: "invalid-name" } },
    });
    expect(add("sse", { type: "sse", url: "https://x/sse" })).toMatchObject({
      ok: false,
      error: { error: { code: "sse-unsupported" } },
    });
    expect(add("files", { command: "y" })).toMatchObject({
      ok: false,
      error: { error: { code: "namespace-clash", detail: "files" } },
    });
    expect(add("git_hub", { command: "y" })).toMatchObject({ ok: true });
    expect(
      proposeAddServers(
        file(USER_TEXT),
        [{ name: "my_tool", entry: { command: "y" } }],
        { kind: "add-mcp-server", otherNames: ["my-tool"] },
        ctx,
      ),
    ).toMatchObject({ ok: false, error: { error: { code: "namespace-clash", detail: "my-tool" } } });
    expect(
      proposeAddServers(
        file("{}", "project-mcp.json"),
        [{ name: "x", entry: { url: "https://x/mcp", auth: { provider: "p" } } }],
        { kind: "add-mcp-server" },
        ctx,
      ),
    ).toMatchObject({ ok: false, error: { error: { code: "auth-in-project" } } });
  });

  it("refuses a file that does not parse", () => {
    expect(
      proposeAddServers(file("{ // no\n}"), [{ name: "a", entry: { command: "a" } }], { kind: "add-mcp-server" }, ctx),
    ).toMatchObject({
      ok: false,
      error: { kind: "parse-error" },
    });
  });
});

describe("update", () => {
  it("changes only what the draft changes and keeps unknown keys and kept secrets", () => {
    const outcome = proposeUpdateServer(
      file(USER_TEXT),
      "github",
      {
        name: "github",
        scope: "global",
        transport: "http",
        url: "https://api.githubcopilot.com/mcp/v2",
        keepHeaders: ["Authorization"],
        exposure: "deferred",
        timeout: 30,
      },
      {},
      ctx,
    );
    expect(textOf(outcome)).toBe(`{
  "$schema": "https://example.com/mcp.schema.json",
  "protocol": "2025-11-25",
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/v2",
      "headers": { "Authorization": "Bearer \${GITHUB_TOKEN}" },
      "x-custom": 1,
      "exposure": "deferred",
      "timeout": 30
    },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    }
  },
  "autoEnableCodemode": false
}
`);
  });

  it("renames a server", () => {
    const outcome = proposeUpdateServer(
      file(USER_TEXT),
      "files",
      { name: "fs", scope: "global", transport: "stdio", command: "npx", args: ["-y", "pkg"], exposure: "direct" },
      {},
      ctx,
    );
    const text = textOf(outcome);
    expect(JSON.parse(text).mcpServers).toEqual({
      github: JSON.parse(USER_TEXT).mcpServers.github,
      fs: { command: "npx", args: ["-y", "pkg"], exposure: "direct" },
    });
    if (!outcome.ok) throw new Error();
    expect(outcome.proposal.summary).toEqual([
      { code: "mcp-server-updated", params: { name: "fs", previousName: "files" } },
    ]);
  });

  it("reports a missing server", () => {
    expect(
      proposeUpdateServer(
        file(USER_TEXT),
        "nope",
        { name: "nope", scope: "global", transport: "stdio", command: "x" },
        {},
        ctx,
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: "not-found", name: "nope" },
    });
  });
});

describe("remove", () => {
  it("removes one entry", () => {
    expect(textOf(proposeRemoveServer(file(USER_TEXT), "github", ctx))).toBe(`{
  "$schema": "https://example.com/mcp.schema.json",
  "protocol": "2025-11-25",
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    }
  },
  "autoEnableCodemode": false
}
`);
  });
});

describe("enable, disable, exposure", () => {
  it("writes enabled: false and removes it again (Pi's default)", () => {
    const disabled = textOf(proposeServerSettings(file(USER_TEXT), "files", { enabled: false }, {}, ctx));
    expect(disabled).toBe(
      USER_TEXT.replace(`"exposure": "direct"\n    }`, `"exposure": "direct",\n      "enabled": false\n    }`),
    );
    expect(textOf(proposeServerSettings(file(disabled), "files", { enabled: true }, {}, ctx))).toBe(USER_TEXT);
  });

  it("changes the exposure in place; codemode is Pi's default and is removed", () => {
    expect(textOf(proposeServerSettings(file(USER_TEXT), "files", { exposure: "hidden" }, {}, ctx))).toBe(
      USER_TEXT.replace(`"exposure": "direct"`, `"exposure": "hidden"`),
    );
    // Removing the last property goes through jsonc-parser's `modify`, which re-indents the previous sibling
    // (a limitation of the shared editor): check the value and that everything around the entry is untouched.
    const codemode = textOf(proposeServerSettings(file(USER_TEXT), "files", { exposure: "codemode" }, {}, ctx));
    expect(JSON.parse(codemode).mcpServers.files).toEqual({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    });
    const head = USER_TEXT.slice(0, USER_TEXT.indexOf('"files"'));
    const tail = USER_TEXT.slice(USER_TEXT.indexOf('\n  },\n  "autoEnableCodemode"'));
    expect(codemode.startsWith(head)).toBe(true);
    expect(codemode.endsWith(tail)).toBe(true);
  });

  it("sets per-tool exposure and removes the map when it becomes empty", () => {
    const withTools = textOf(
      proposeServerSettings(
        file(USER_TEXT),
        "github",
        { exposure: "hidden", toolExposure: { search_code: "direct", "get_*": "direct" } },
        {},
        ctx,
      ),
    );
    expect(withTools).toBe(`{
  "$schema": "https://example.com/mcp.schema.json",
  "protocol": "2025-11-25",
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer \${GITHUB_TOKEN}" },
      "x-custom": 1,
      "exposure": "hidden",
      "toolExposure": {
        "search_code": "direct",
        "get_*": "direct"
      }
    },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    }
  },
  "autoEnableCodemode": false
}
`);
    // Changing one tool touches one line.
    const oneTool = textOf(
      proposeServerSettings(
        file(withTools),
        "github",
        { toolExposure: { search_code: "direct", "get_*": "deferred" } },
        {},
        ctx,
      ),
    );
    expect(oneTool).toBe(withTools.replace(`"get_*": "direct"`, `"get_*": "deferred"`));
    const cleared = textOf(proposeServerSettings(file(oneTool), "github", { toolExposure: {} }, {}, ctx));
    expect(JSON.parse(cleared).mcpServers.github.toolExposure).toBeUndefined();
  });

  it("creates a project override that keeps explicit defaults", () => {
    const base = { command: "npx", exposure: "direct" as const };
    const project = textOf(
      proposeServerSettings(
        file(undefined, "project-mcp.json"),
        "files",
        { enabled: false },
        { createOverride: true, baseConfig: base },
        ctx,
      ),
    );
    expect(project).toBe(`{
  "mcpServers": {
    "files": {
      "enabled": false
    }
  }
}
`);
    // Re-enabling in the project writes `true` (it replaces the user value) instead of removing the key.
    expect(
      textOf(
        proposeServerSettings(file(project, "project-mcp.json"), "files", { enabled: true }, { baseConfig: base }, ctx),
      ),
    ).toBe(project.replace('"enabled": false', '"enabled": true'));
    expect(
      textOf(
        proposeServerSettings(
          file(project, "project-mcp.json"),
          "files",
          { exposure: "codemode" },
          { baseConfig: base },
          ctx,
        ),
      ),
    ).toBe(project.replace('"enabled": false', '"enabled": false,\n      "exposure": "codemode"'));
  });

  it("refuses an invalid exposure and reports no change", () => {
    expect(proposeServerSettings(file(USER_TEXT), "files", { exposure: "sideways" as never }, {}, ctx)).toMatchObject({
      ok: false,
      error: { kind: "validation", error: { code: "invalid-exposure" } },
    });
    expect(proposeServerSettings(file(USER_TEXT), "files", { exposure: "direct" }, {}, ctx)).toEqual({
      ok: false,
      error: { kind: "no-change" },
    });
  });
});

describe("diffEdits", () => {
  it("recurses into objects and replaces arrays whole", () => {
    const text = '{\n  "a": {\n    "x": 1,\n    "y": [1, 2]\n  }\n}\n';
    const out = diffEdits(text, io.edit, ["a"], { x: 1, y: [1, 2] }, { x: 2, y: [1, 2] });
    expect(out).toBe('{\n  "a": {\n    "x": 2,\n    "y": [1, 2]\n  }\n}\n');
  });
});
