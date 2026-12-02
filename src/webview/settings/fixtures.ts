// Settings snapshots for the gallery, the harness and the component tests. The shared fixtures in
// src/shared/protocol/fixtures are chat-only; these cover every state of the five tabs.

import type { ConfigProposal } from "@shared/proposals";
import type { SettingsSnapshot, SettingsTab } from "@shared/protocol/settings";
import type { Drafts } from "./client";

const AGENT = "/Users/dev/.pi/agent";

function proposal(
  id: string,
  kind: ConfigProposal["target"]["kind"],
  file: string,
  summary: ConfigProposal["summary"],
): ConfigProposal {
  return {
    id,
    target: { kind, path: file, scope: kind === "project-mcp.json" ? "project" : "user", exists: true },
    kind: kind === "mcp.json" ? "update-mcp-server" : kind === "settings.json" ? "set-default-model" : "update-model",
    baseHash: "0f1e2d",
    before: "",
    after: "",
    summary,
    affectsCli: true,
    followUp: ["refresh-models"],
    createdAt: 1_765_000_000_000,
  };
}

/** Everything configured: two local servers, an SSH tunnel that needs a key, three MCP servers, Brave search. */
export function fullSnapshot(): SettingsSnapshot {
  return {
    schema: 1,
    rev: 1,
    locale: "en",
    pi: { found: true, path: "/opt/homebrew/bin/pi", version: "1.0.2", supported: true, agentDir: AGENT },
    workspace: { folder: "/Users/dev/src/atelier", trusted: true, projectTrusted: true },
    models: {
      file: { kind: "models.json", path: `${AGENT}/models.json`, exists: true },
      detecting: false,
      endpoints: [
        {
          origin: "http://127.0.0.1:8080",
          source: "default-port",
          status: "ok",
          kind: "llamacpp",
          models: [
            {
              id: "qwen3-coder-30b",
              contextWindow: 32768,
              contextWindowSource: "runtime",
              trainingContextWindow: 262144,
              loaded: true,
              vision: false,
              tools: true,
              reasoning: { mode: "chat-template" },
            },
            { id: "gemma-3-27b", loaded: false, vision: true, reasoning: { mode: "none" } },
          ],
          warnings: [
            { code: "model-not-loaded", modelId: "gemma-3-27b" },
            { code: "context-unknown", modelId: "gemma-3-27b" },
          ],
          hasKey: false,
          existingProviderIds: ["llamacpp-8080"],
          probedAt: 1_765_000_000_000,
        },
        {
          origin: "http://127.0.0.1:8002",
          source: "user",
          status: "needs-key",
          models: [],
          warnings: [],
          hasKey: false,
          existingProviderIds: [],
        },
        {
          origin: "http://127.0.0.1:11434",
          source: "default-port",
          status: "absent",
          models: [],
          warnings: [],
          hasKey: false,
          existingProviderIds: [],
        },
      ],
      configured: [
        {
          key: "llamacpp-8080/qwen3-coder-30b",
          providerId: "llamacpp-8080",
          modelId: "qwen3-coder-30b",
          name: "Qwen3 Coder 30B",
          baseUrl: "http://127.0.0.1:8080/v1",
          api: "openai-completions",
          contextWindow: 32768,
          maxTokens: 8192,
          reasoning: true,
          vision: false,
          local: true,
        },
        {
          key: "gpu-box/gemma-3-27b",
          providerId: "gpu-box",
          modelId: "gemma-3-27b",
          baseUrl: "http://127.0.0.1:8002/v1",
          api: "openai-completions",
          contextWindow: 131072,
          maxTokens: 8192,
          reasoning: false,
          vision: true,
          local: true,
        },
      ],
      defaultModel: { providerId: "llamacpp-8080", modelId: "qwen3-coder-30b" },
      health: { "llamacpp-8080/qwen3-coder-30b": { state: "ok", checkedAt: 1_765_000_000_000, latencyMs: 12 } },
      deepChecks: {},
      tuning: [
        {
          modelKey: "llamacpp-8080/qwen3-coder-30b",
          contextWindow: 32768,
          current: { reserveTokens: 16384, keepRecentTokens: 20000 },
          proposed: { reserveTokens: 4096, keepRecentTokens: 10035 },
        },
      ],
      checking: [],
    },
    mcp: {
      userFile: { kind: "mcp.json", path: `${AGENT}/mcp.json`, exists: true },
      projectFile: { kind: "project-mcp.json", path: "/Users/dev/src/atelier/.pi/mcp.json", exists: true },
      servers: [
        {
          name: "github",
          scope: "global",
          source: `${AGENT}/mcp.json`,
          transport: "http",
          url: "https://api.githubcopilot.com/mcp/",
          usesOAuth: true,
          missingEnv: [],
          exposure: "hidden",
          toolExposure: { create_issue: "direct", search_code: "direct" },
          state: "connected",
          tools: [
            { name: "create_issue", exposure: "direct", overridden: true },
            { name: "search_code", exposure: "direct", overridden: true },
            { name: "list_pull_requests", exposure: "hidden", overridden: false },
            { name: "get_file_contents", exposure: "hidden", overridden: false },
          ],
          directToolTokens: 1450,
        },
        {
          name: "filesystem",
          scope: "global",
          source: `${AGENT}/mcp.json`,
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/dev/notes"],
          missingEnv: [],
          exposure: "direct",
          state: "connected",
          tools: [
            { name: "read_file", exposure: "direct", overridden: false },
            { name: "list_directory", exposure: "direct", overridden: false },
          ],
          directToolTokens: 620,
        },
        {
          name: "brave-search",
          scope: "global",
          source: `${AGENT}/mcp.json`,
          transport: "stdio",
          command: "npx",
          args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"],
          env: { BRAVE_API_KEY: { kind: "env", names: ["BRAVE_API_KEY"], mixed: false } },
          missingEnv: ["BRAVE_API_KEY"],
          exposure: "direct",
          timeout: 30,
          state: "failed",
          error: "Server exited: BRAVE_API_KEY is not set",
        },
        {
          name: "docs",
          scope: "project",
          source: "/Users/dev/src/atelier/.pi/mcp.json",
          transport: "stdio",
          command: "node",
          args: ["tools/docs-mcp.js"],
          missingEnv: [],
          exposure: "deferred",
          state: "connected",
          tools: [{ name: "search_docs", exposure: "deferred", overridden: false }],
        },
      ],
      validationErrors: [],
      status: { state: "done", checkedAt: 1_765_000_000_000, errors: [] },
      importCandidates: [],
      presets: [{ id: "brave-search", name: "brave-search", installed: true, missingEnv: ["BRAVE_API_KEY"] }],
      contextWindow: 32768,
    },
    web: {
      enabled: true,
      provider: "brave",
      braveMode: "web",
      allowLocalFetch: "never",
      allowedDomains: ["docs.python.org", "developer.mozilla.org"],
      keys: {
        brave: { set: true, source: "secret-storage" },
        tavily: { set: false, source: null },
        exa: { set: true, source: "environment" },
        searxng: { set: false, source: null },
      },
      duplicateOfMcpPreset: false,
    },
    permissions: {
      defaultMode: "ask",
      availableModes: ["ask", "acceptEdits", "auto", "plan"],
      rules: [
        { id: "r1", scope: "workspace", effect: "allow", tool: "bash", pattern: "npm test *" },
        { id: "r2", scope: "workspace", effect: "allow", tool: "edit, write", pattern: "src/**" },
        { id: "r3", scope: "user", effect: "allow", tool: "mcp__github__search_code" },
        { id: "r4", scope: "user", effect: "deny", tool: "web_fetch", pattern: "pastebin.com" },
      ],
      protectedPaths: ["**/.git/**", "**/.env", "**/.env.*", "**/.pi/**", "**/.vscode/**", "**/.ssh/**"],
      openDiffInEditor: "onRequest",
      notifyWhenHidden: true,
    },
    advanced: {
      piPath: "",
      extraArgs: [],
      checkpoints: { enabled: true, bytesUsed: 12_400_000, limitBytes: 500_000_000, retentionDays: 14 },
      guard: { enabled: true },
      extraEndpoints: ["http://127.0.0.1:8002"],
      envNames: ["HTTPS_PROXY", "LOCAL_LLM_API_KEY"],
    },
    proposals: [],
  };
}

function edit(change: (snapshot: SettingsSnapshot) => void): () => SettingsSnapshot {
  return () => {
    const snapshot = fullSnapshot();
    change(snapshot);
    return snapshot;
  };
}

export interface SettingsFixture {
  id: string;
  title: string;
  tab: SettingsTab;
  /** null: before the first snapshot. */
  snapshot(): SettingsSnapshot | null;
  drafts?: Drafts;
}

export const SETTINGS_FIXTURES: SettingsFixture[] = [
  { id: "settings/connecting", title: "Before the first snapshot", tab: "models", snapshot: () => null },
  { id: "settings/models", title: "Models: servers, table, tuning", tab: "models", snapshot: fullSnapshot },
  {
    id: "settings/models-empty",
    title: "Models: nothing detected, nothing configured",
    tab: "models",
    snapshot: edit((s) => {
      s.models.endpoints = [];
      s.models.configured = [];
      s.models.tuning = [];
      s.models.health = {};
      delete s.models.defaultModel;
      s.models.file.exists = false;
    }),
  },
  {
    id: "settings/models-detecting",
    title: "Models: scanning",
    tab: "models",
    snapshot: edit((s) => {
      s.models.detecting = true;
    }),
  },
  {
    id: "settings/models-checks",
    title: "Models: drift, deep check with suggestions, a check running",
    tab: "models",
    snapshot: edit((s) => {
      s.models.health["gpu-box/gemma-3-27b"] = {
        state: "ctx-drift",
        checkedAt: 1_765_000_000_000,
        configured: 131072,
        actual: 65536,
      };
      s.models.deepChecks["llamacpp-8080/qwen3-coder-30b"] = {
        checkedAt: 1_765_000_000_000,
        ok: false,
        ttftMs: 1800,
        tokensPerSecond: 41.3,
        usageReported: false,
        reasoningSeparated: false,
        toolCallOk: true,
        suggestions: [
          { field: "supportsUsageInStreaming", value: false, reason: "no-usage-in-stream" },
          { field: "thinkingFormat", value: "qwen-chat-template", reason: "reasoning-in-content" },
        ],
      };
      s.models.checking = ["gpu-box/gemma-3-27b"];
    }),
  },
  {
    id: "settings/models-unsaved",
    title: "Models: edits and pending proposals, file changed on disk",
    tab: "models",
    snapshot: edit((s) => {
      s.models.file.changedOnDisk = true;
      s.proposals = [
        proposal("p1", "models.json", `${AGENT}/models.json`, [
          { code: "model-removed", params: { modelKey: "gpu-box/gemma-3-27b" } },
        ]),
        proposal("p2", "settings.json", `${AGENT}/settings.json`, [
          { code: "compaction-override-set", params: { modelKey: "llamacpp-8080/qwen3-coder-30b" } },
        ]),
      ];
    }),
    drafts: {
      models: { "llamacpp-8080/qwen3-coder-30b": { contextWindow: "65536", reasoning: false } },
      defaultModel: "gpu-box/gemma-3-27b",
      mcp: {},
    },
  },
  {
    id: "settings/models-parse-error",
    title: "Models: models.json does not parse",
    tab: "models",
    snapshot: edit((s) => {
      s.models.file.parseError = "Unexpected token } at line 14, column 3";
      s.models.configured = [];
      s.models.tuning = [];
    }),
  },
  { id: "settings/mcp", title: "MCP: servers, tools, cost, Brave key missing", tab: "mcp", snapshot: fullSnapshot },
  {
    id: "settings/mcp-refreshing",
    title: "MCP: status check running, with errors from the last one",
    tab: "mcp",
    snapshot: edit((s) => {
      const github = s.mcp.servers.find((server) => server.name === "github");
      if (github) github.state = "needs-auth";
      s.mcp.status = { state: "refreshing", errors: ['mcp.json: server "legacy" uses type "sse"'] };
      s.mcp.validationErrors = [{ code: "sse-unsupported", name: "legacy" }];
    }),
  },
  {
    id: "settings/mcp-read-only",
    title: "MCP: replaced by pi-mcp-adapter (read-only)",
    tab: "mcp",
    snapshot: edit((s) => {
      s.mcp.replacedBy = "pi-mcp-adapter";
    }),
  },
  {
    id: "settings/mcp-untrusted-project",
    title: "MCP: project servers ignored (project not trusted)",
    tab: "mcp",
    snapshot: edit((s) => {
      s.workspace.projectTrusted = null;
      s.mcp.status.note = "Project MCP configuration ignored: project is not trusted";
      const docs = s.mcp.servers.find((server) => server.name === "docs");
      if (docs) {
        delete docs.state;
        delete docs.tools;
      }
    }),
  },
  {
    id: "settings/mcp-import",
    title: "MCP: import candidates and the Brave preset",
    tab: "mcp",
    snapshot: edit((s) => {
      s.mcp.servers = [];
      s.mcp.presets = [{ id: "brave-search", name: "brave-search", installed: false, missingEnv: ["BRAVE_API_KEY"] }];
      s.mcp.importCandidates = [
        {
          id: "c1",
          source: "claude-code",
          path: "/Users/dev/.claude.json",
          servers: [
            {
              name: "context7",
              originalName: "context7",
              origin: "user",
              config: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
              warnings: [],
              requiredEnv: [],
            },
            {
              name: "linear",
              originalName: "linear",
              origin: "user",
              skipped: { reason: "sse", suggestedUrl: "https://mcp.linear.app/mcp" },
              warnings: [],
              requiredEnv: [],
            },
          ],
        },
        {
          id: "c2",
          source: "vscode",
          path: "/Users/dev/Library/Application Support/Code/User/mcp.json",
          servers: [
            {
              name: "postgres",
              originalName: "postgres",
              origin: "user",
              config: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"] },
              warnings: [{ code: "input-needs-env", detail: "PG_URL" }],
              requiredEnv: [{ name: "PG_URL", from: "pg-url", secret: true }],
            },
          ],
        },
      ];
    }),
  },
  { id: "settings/web", title: "Web search: Brave with a key", tab: "web", snapshot: fullSnapshot },
  {
    id: "settings/web-test-ok",
    title: "Web search: test passed",
    tab: "web",
    snapshot: edit((s) => {
      s.web.test = { provider: "brave", state: "ok", at: 1_765_000_000_000, latencyMs: 420, resultCount: 5 };
    }),
  },
  {
    id: "settings/web-test-failed",
    title: "Web search: SearXNG without JSON, test failed",
    tab: "web",
    snapshot: edit((s) => {
      s.web.provider = "searxng";
      s.web.searxngUrl = "http://127.0.0.1:8888";
      s.web.test = { provider: "searxng", state: "failed", at: 1_765_000_000_000, message: "searxng-json-disabled" };
    }),
  },
  {
    id: "settings/web-duplicate",
    title: "Web search: Brave MCP preset installed too; local fetch asks",
    tab: "web",
    snapshot: edit((s) => {
      s.web.duplicateOfMcpPreset = true;
      s.web.allowLocalFetch = "ask";
      s.web.allowedDomains = [];
      s.web.keys.brave = { set: false, source: null };
      s.web.test = { provider: "brave", state: "running", at: 1_765_000_000_000 };
    }),
  },
  {
    id: "settings/permissions",
    title: "Permissions: rules and protected paths",
    tab: "permissions",
    snapshot: fullSnapshot,
  },
  {
    id: "settings/permissions-untrusted",
    title: "Permissions: Restricted Mode",
    tab: "permissions",
    snapshot: edit((s) => {
      s.workspace.trusted = false;
      s.permissions.availableModes = ["ask", "plan"];
      s.permissions.rules = s.permissions.rules.filter((rule) => rule.scope === "user");
    }),
  },
  { id: "settings/advanced", title: "Advanced: Pi found, guard on", tab: "advanced", snapshot: fullSnapshot },
  {
    id: "settings/advanced-pi-missing",
    title: "Advanced: Pi not found",
    tab: "advanced",
    snapshot: edit((s) => {
      s.pi = { found: false, supported: false, agentDir: AGENT };
      s.advanced.piPath = "/usr/local/bin/pi";
      s.advanced.extraArgs = ["--offline"];
      s.advanced.guard = { enabled: true, capTokens: 4000 };
    }),
  },
];
