import type { ConfiguredModel, ModelKey } from "@shared/models";
import type { ApplyResult, ConfigFileKind, ConfigProposal } from "@shared/proposals";
import type {
  EndpointVM,
  McpTab,
  SettingsHostMsg,
  SettingsIntentName,
  WebKeyStatus,
  WebTestResult,
  WorkspaceInfo,
} from "@shared/protocol/settings";
import type { WebProviderId, WebSettings } from "@shared/web";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyValueStore } from "../ports";
import type { ConfigFileSnapshot } from "./config/apply";
import type { McpIntentName } from "./mcp/intents";
import {
  type DestructiveAction,
  isKeyReference,
  type McpPort,
  type ModelsPort,
  NO_CHANGE,
  type PrivilegedChange,
  proposalForWebview,
  ruleToVM,
  SettingsController,
  type SettingsControllerDeps,
  type WebPort,
} from "./settingsController";

const SECRET = "sk-SECRET-1234567890";
const AGENT = "/agent";
const PATHS = {
  agentDir: AGENT,
  modelsJson: `${AGENT}/models.json`,
  settingsJson: `${AGENT}/settings.json`,
  mcpJson: `${AGENT}/mcp.json`,
  authJson: `${AGENT}/auth.json`,
  mcpAuthJson: `${AGENT}/mcp-auth.json`,
  trustJson: `${AGENT}/trust.json`,
  sessionsDir: `${AGENT}/sessions`,
};

let counter = 0;
function proposal(kind: ConfigFileKind, path: string, extra: Partial<ConfigProposal> = {}): ConfigProposal {
  counter += 1;
  return {
    id: `p${counter}`,
    target: { kind, path, scope: kind === "project-mcp.json" ? "project" : "user", exists: true },
    kind: kind === "mcp.json" ? "add-mcp-server" : "update-model",
    baseHash: "hash-1",
    // The texts can contain literal keys: they must never reach the webview.
    before: `{ "apiKey": "${SECRET}" }`,
    after: `{ "apiKey": "${SECRET}", "x": 1 }`,
    summary: [
      { code: kind === "mcp.json" ? "mcp-server-added" : "model-updated", params: { modelKey: "llamacpp-8080/qwen" } },
    ],
    affectsCli: true,
    followUp: [],
    createdAt: 0,
    ...extra,
  };
}

const MODEL: ConfiguredModel = {
  key: "llamacpp-8080/qwen",
  providerId: "llamacpp-8080",
  modelId: "qwen",
  baseUrl: "http://127.0.0.1:8080/v1",
  contextWindow: 32768,
  maxTokens: 8192,
  reasoning: true,
  vision: false,
  local: true,
};

const ENDPOINT: EndpointVM = {
  origin: "http://127.0.0.1:8080",
  source: "default-port",
  status: "ok",
  kind: "llamacpp",
  models: [{ id: "qwen", contextWindow: 32768, vision: false, reasoning: { mode: "none" } }],
  warnings: [],
  hasKey: false,
  existingProviderIds: [],
};

function fakeModels() {
  const ok = (key: ModelKey) => ({
    ok: true as const,
    proposal: proposal("models.json", PATHS.modelsJson, { id: `m-${key}-${++counter}` }),
  });
  return {
    paths: vi.fn(async () => PATHS),
    detect: vi.fn(async () => [ENDPOINT]),
    endpoints: vi.fn(() => [ENDPOINT]),
    probe: vi.fn(async (url: string) =>
      url.includes("8002") ? { ...ENDPOINT, origin: "http://127.0.0.1:8002", source: "user" as const } : undefined,
    ),
    setEndpointKey: vi.fn(async (origin: string, _key: string) => ({ ...ENDPOINT, origin, hasKey: true })),
    clearEndpointKey: vi.fn(async (origin: string) => ({ ...ENDPOINT, origin, hasKey: false })),
    configured: vi.fn(async () => ({
      file: { kind: "models.json" as const, path: PATHS.modelsJson, exists: true },
      models: [MODEL],
    })),
    proposeAdd: vi.fn(async (_req: unknown) => ({
      proposal: proposal("models.json", PATHS.modelsJson),
      providerId: "llamacpp-8080",
      existingProvider: false,
      missingContextWindow: [],
      alreadyConfigured: [],
      warnings: [],
    })),
    proposeEdit: vi.fn(async (key: ModelKey, _changes: unknown) => ok(key)),
    proposeRemove: vi.fn(async (key: ModelKey) => ok(key)),
    proposeDefault: vi.fn(async (key: ModelKey) => ({
      ok: true as const,
      proposal: proposal("settings.json", PATHS.settingsJson, { id: `d-${key}` }),
    })),
    proposeCompat: vi.fn(async (key: ModelKey, _fields: string[]) => ok(key)),
    proposeTuning: vi.fn(async (key: ModelKey, scope: string) =>
      scope === "session-only"
        ? undefined
        : { ok: true as const, proposal: proposal("settings.json", PATHS.settingsJson, { id: `t-${key}` }) },
    ),
    tuning: vi.fn(async () => []),
    checkHealth: vi.fn(async () => ({ state: "ok" as const, checkedAt: 1, latencyMs: 12 })),
    deepCheck: vi.fn(async () => ({ checkedAt: 1, ok: true, ttftMs: 800, tokensPerSecond: 41, suggestions: [] })),
    review: vi.fn(
      async (p: ConfigProposal): Promise<ApplyResult> => ({ ok: true, proposalId: p.id, newHash: "hash-2" }),
    ),
    openDiff: vi.fn(async (_p: ConfigProposal) => {}),
  } satisfies ModelsPort;
}

function fakeWeb() {
  const keys: Record<WebProviderId, WebKeyStatus> = {
    brave: { set: false, source: null },
    tavily: { set: false, source: null },
    exa: { set: true, source: "environment" },
    searxng: { set: false, source: null },
  };
  const settings: WebSettings = {
    enabled: true,
    provider: "brave",
    braveMode: "web",
    allowLocalFetch: "never",
    allowedDomains: ["docs.python.org"],
  };
  return {
    keys,
    settings,
    readSettings: vi.fn(() => settings),
    keyStatus: vi.fn(async () => ({ ...keys })),
    setKey: vi.fn(async (provider: WebProviderId, _key: string) => {
      keys[provider] = { set: true, source: "secret-storage" };
    }),
    clearKey: vi.fn(async (provider: WebProviderId) => {
      keys[provider] = { set: false, source: null };
    }),
    test: vi.fn(
      async (provider?: WebProviderId): Promise<WebTestResult> => ({
        provider: provider ?? "brave",
        state: "ok",
        at: 5,
        latencyMs: 320,
        resultCount: 1,
      }),
    ),
  } satisfies WebPort & Record<string, unknown>;
}

function mcpTab(): McpTab {
  return {
    userFile: { kind: "mcp.json", path: PATHS.mcpJson, exists: true },
    projectFile: { kind: "project-mcp.json", path: "/work/.pi/mcp.json", exists: false },
    servers: [
      {
        name: "github",
        scope: "global",
        source: PATHS.mcpJson,
        transport: "http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: { Authorization: { kind: "literal" } },
        missingEnv: [],
        exposure: "direct",
        state: "connected",
        tools: [{ name: "create_issue", exposure: "direct", overridden: false }],
        directToolTokens: 420,
      },
    ],
    validationErrors: [],
    status: { state: "done", checkedAt: 3, errors: [] },
    importCandidates: [],
    presets: [{ id: "brave-search", name: "brave-search", installed: true, missingEnv: ["BRAVE_API_KEY"] }],
  };
}

function fakeMcp() {
  const handled: { name: string; payload: unknown }[] = [];
  const api = {
    handled,
    tab: vi.fn(async () => mcpTab()),
    handleIntent: vi.fn(async (name: McpIntentName, payload: unknown) => {
      handled.push({ name, payload });
      if (name.startsWith("mcp.propose")) {
        return { ok: true, data: { proposal: proposal("mcp.json", PATHS.mcpJson), errors: [] } };
      }
      if (name === "mcp.scanImports") return { ok: true, data: { candidates: [] } };
      if (name === "mcp.login") return { ok: true, data: { started: true } };
      return { ok: true, data: {} };
    }) as unknown as McpPort["handleIntent"],
    applyProposal: vi.fn(async (p: ConfigProposal) => ({
      result: { ok: true, proposalId: p.id, newHash: "hash-2" } as ApplyResult,
    })),
    proposePreset: vi.fn(async (_id: string, _choices: unknown) => ({
      ok: true as const,
      proposal: proposal("mcp.json", PATHS.mcpJson),
    })),
    storeSecret: vi.fn(async (_variable: string, _value: string) => {}),
    discard: vi.fn((_p: ConfigProposal) => {}),
    filePath: vi.fn((kind: "mcp.json" | "project-mcp.json") => (kind === "mcp.json" ? PATHS.mcpJson : undefined)),
  };
  return api;
}

function memoryStore(initial: Record<string, unknown> = {}): KeyValueStore & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: <T>(key: string) => data[key] as T | undefined,
    set: async (key, value) => {
      data[key] = value;
    },
  };
}

interface Harness {
  controller: SettingsController;
  models: ReturnType<typeof fakeModels>;
  web: ReturnType<typeof fakeWeb>;
  mcp: ReturnType<typeof fakeMcp>;
  config: Map<string, unknown>;
  workspace: WorkspaceInfo;
  rules: { workspace: ReturnType<typeof memoryStore>; user: ReturnType<typeof memoryStore> };
  files: Map<string, ConfigFileSnapshot>;
  logs: string[];
  patches: Extract<SettingsHostMsg, { type: "patch" }>[];
  deps: SettingsControllerDeps;
  opened: string[];
  /** What the host's modal was asked, and what it answers (security audit B-7). */
  confirmations: PrivilegedChange[][];
  /** Actions that cannot be undone, as the host's modal was asked about them. */
  destructive: DestructiveAction[];
  answer: { value: boolean };
}

function setup(): Harness {
  const models = fakeModels();
  const web = fakeWeb();
  const mcp = fakeMcp();
  const config = new Map<string, unknown>([
    ["approval.defaultMode", "acceptEdits"],
    ["pi.env", { BRAVE_API_KEY: SECRET, HTTPS_PROXY: "http://proxy" }],
    ["pi.extraArgs", ["--verbose"]],
    ["local.endpoints", ["http://127.0.0.1:8002"]],
    ["guard.capTokens", 2000],
  ]);
  const workspace: WorkspaceInfo = { folder: "/work", trusted: true, projectTrusted: null };
  const rules = {
    workspace: memoryStore({
      "approval.rules.v1": [
        { id: "w1", scope: "workspace", effect: "allow", match: { kind: "bashPrefix", prefix: "npm test" } },
        { id: "junk", scope: "workspace", effect: "allow" },
      ],
    }),
    user: memoryStore({
      "approval.rules.v1": [
        { id: "u1", scope: "user", effect: "deny", match: { kind: "webDomain", domain: "evil.example" } },
      ],
    }),
  };
  const files = new Map<string, ConfigFileSnapshot>([
    [PATHS.modelsJson, { path: PATHS.modelsJson, exists: true, text: "{}", hash: "hash-1" }],
    [
      PATHS.settingsJson,
      {
        path: PATHS.settingsJson,
        exists: true,
        text: JSON.stringify({ defaultProvider: "llamacpp-8080", defaultModel: "qwen" }),
        hash: "hash-1",
      },
    ],
    [PATHS.mcpJson, { path: PATHS.mcpJson, exists: true, text: "{}", hash: "hash-1" }],
  ]);
  const logs: string[] = [];
  const log = (level: string) => (message: string) => logs.push(`${level} ${message}`);
  const opened: string[] = [];
  const confirmations: PrivilegedChange[][] = [];
  const destructive: DestructiveAction[] = [];
  const answer = { value: true };
  const deps: SettingsControllerDeps = {
    confirmPrivileged: async (changes) => {
      confirmations.push([...changes]);
      return answer.value;
    },
    confirmDestructive: async (action) => {
      destructive.push(action);
      return answer.value;
    },
    logger: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
    locale: "ja",
    models,
    web,
    mcp,
    config: {
      get: (key) => config.get(key),
      update: async (key, value) => {
        if (value === undefined) config.delete(key);
        else config.set(key, value);
      },
    },
    pi: async () => ({ found: true, path: "/usr/local/bin/pi", version: "1.0.2", supported: true, agentDir: AGENT }),
    workspace: () => workspace,
    rules,
    protectedPaths: () => ["**/.git/**", "**/.env"],
    openFile: async (path) => {
      opened.push(path);
    },
    showLogs: () => opened.push("logs"),
    openVsCodeSettings: async (key) => {
      opened.push(`settings:${key}`);
    },
    readConfigFile: async (path) => files.get(path) ?? { path, exists: false, text: "", hash: null },
    now: () => 1000,
  };
  const controller = new SettingsController(deps);
  const patches: Harness["patches"] = [];
  controller.onDidChange((message) => patches.push(message));
  return {
    controller,
    models,
    web,
    mcp,
    config,
    workspace,
    rules,
    files,
    logs,
    patches,
    deps,
    opened,
    confirmations,
    destructive,
    answer,
  };
}

let h: Harness;
beforeEach(() => {
  h = setup();
});

async function call(name: SettingsIntentName, payload: unknown = {}) {
  const result = await h.controller.handle(name, payload);
  await h.controller.idle();
  return result;
}

describe("snapshot", () => {
  it("builds every section from the services and the settings", async () => {
    const snapshot = await h.controller.snapshot();
    expect(snapshot).toMatchObject({ schema: 1, rev: 1, locale: "ja" });
    expect(snapshot.pi).toEqual({
      found: true,
      path: "/usr/local/bin/pi",
      version: "1.0.2",
      supported: true,
      agentDir: AGENT,
    });
    expect(snapshot.models.configured).toEqual([MODEL]);
    expect(snapshot.models.defaultModel).toEqual({ providerId: "llamacpp-8080", modelId: "qwen" });
    // Derived from models.json, not from the stale probe.
    expect(snapshot.models.endpoints[0]?.existingProviderIds).toEqual(["llamacpp-8080"]);
    expect(snapshot.mcp.servers[0]?.name).toBe("github");
    expect(snapshot.web).toMatchObject({
      provider: "brave",
      allowedDomains: ["docs.python.org"],
      duplicateOfMcpPreset: true,
    });
    expect(snapshot.web.keys.exa).toEqual({ set: true, source: "environment" });
    expect(snapshot.permissions).toMatchObject({
      defaultMode: "acceptEdits",
      availableModes: ["ask", "acceptEdits", "auto", "plan"],
      protectedPaths: ["**/.git/**", "**/.env"],
      notifyWhenHidden: true,
    });
    expect(snapshot.permissions.rules).toEqual([
      { id: "w1", scope: "workspace", effect: "allow", tool: "bash", pattern: "npm test *" },
      { id: "u1", scope: "user", effect: "deny", tool: "web_fetch", pattern: "evil.example" },
    ]);
    expect(snapshot.advanced).toMatchObject({
      extraArgs: ["--verbose"],
      extraEndpoints: ["http://127.0.0.1:8002"],
      envNames: ["BRAVE_API_KEY", "HTTPS_PROXY"],
      guard: { enabled: true, capTokens: 2000 },
      checkpoints: { enabled: true },
    });
    expect(snapshot.proposals).toEqual([]);
  });

  it("limits modes and hides workspace rules in an untrusted workspace", async () => {
    h.workspace.trusted = false;
    const snapshot = await h.controller.snapshot();
    expect(snapshot.permissions.availableModes).toEqual(["ask", "plan"]);
    expect(snapshot.permissions.rules.map((r) => r.id)).toEqual(["u1"]);
    expect(await call("permissions.setDefaultMode", { mode: "auto" })).toEqual({
      ok: false,
      error: { code: "untrusted-workspace" },
    });
  });

  it("keeps the last good section when a service fails", async () => {
    await h.controller.snapshot();
    h.mcp.tab.mockRejectedValueOnce(new Error("boom"));
    const again = await h.controller.snapshot();
    expect(again.mcp.servers[0]?.name).toBe("github");
    expect(h.logs.some((line) => line.startsWith("warn") && line.includes("mcp"))).toBe(true);
  });

  it("sends a patch with only the sections that changed, in revision order", async () => {
    await h.controller.snapshot();
    h.web.settings.provider = "tavily";
    h.controller.invalidate(["web", "permissions"]);
    await h.controller.idle();
    expect(h.patches).toHaveLength(1);
    expect(h.patches[0]?.rev).toBe(2);
    expect(Object.keys(h.patches[0]?.patch ?? {})).toEqual(["web"]);
    h.controller.invalidate(["web"]);
    await h.controller.idle();
    expect(h.patches).toHaveLength(1);
  });

  it("marks a file whose pending proposal was computed against older content", async () => {
    await call("models.proposeEdit", { modelKey: MODEL.key, contextWindow: 16384 });
    h.files.set(PATHS.modelsJson, { path: PATHS.modelsJson, exists: true, text: "{ }", hash: "hash-9" });
    const snapshot = await h.controller.snapshot();
    expect(snapshot.models.file.changedOnDisk).toBe(true);
  });
});

describe("secrets", () => {
  it("never puts keys or proposal texts into snapshots, replies or logs", async () => {
    const replies: unknown[] = [];
    await h.controller.snapshot();
    replies.push(await call("models.setEndpointKey", { origin: ENDPOINT.origin, key: SECRET }));
    replies.push(await call("web.setKey", { provider: "brave", key: SECRET }));
    replies.push(await call("mcp.setSecret", { variable: "BRAVE_API_KEY", value: SECRET }));
    replies.push(await call("mcp.proposePreset", { presetId: "brave-search", keys: { BRAVE_API_KEY: SECRET } }));
    replies.push(
      await call("models.proposeAdd", { origin: ENDPOINT.origin, modelIds: ["qwen"], apiKeyRef: "$LOCAL_KEY" }),
    );
    const snapshot = await h.controller.snapshot();
    const everything = JSON.stringify({ snapshot, replies, patches: h.patches, logs: h.logs });
    expect(everything).not.toContain(SECRET);
    expect(snapshot.proposals).toHaveLength(2);
    expect(snapshot.proposals.every((p) => p.before === "" && p.after === "")).toBe(true);
    // The keys did reach the services.
    expect(h.models.setEndpointKey).toHaveBeenCalledWith(ENDPOINT.origin, SECRET);
    expect(h.web.setKey).toHaveBeenCalledWith("brave", SECRET);
    expect(h.mcp.storeSecret).toHaveBeenCalledWith("BRAVE_API_KEY", SECRET);
    expect(h.mcp.proposePreset).toHaveBeenCalledWith("brave-search", {
      BRAVE_API_KEY: { kind: "secret-storage", variable: "BRAVE_API_KEY", value: SECRET },
    });
  });

  it("refuses keys that cannot be keys", async () => {
    expect(await call("web.setKey", { provider: "brave", key: "two words" })).toMatchObject({
      ok: false,
      error: { code: "invalid-input" },
    });
    expect(await call("web.setKey", { provider: "searxng", key: "abc" })).toMatchObject({ ok: false });
    expect(await call("models.setEndpointKey", { origin: ENDPOINT.origin, key: "" })).toMatchObject({ ok: false });
    expect(await call("mcp.setSecret", { variable: "1BAD", value: "x" })).toMatchObject({ ok: false });
    // Audit B-5: a name that changes how Pi runs.
    for (const variable of ["NODE_OPTIONS", "PIA_PROJECT_TRUST", "LD_PRELOAD", "PATH"]) {
      expect(await call("mcp.setSecret", { variable, value: "x" })).toMatchObject({
        ok: false,
        error: { code: "invalid-input" },
      });
    }
    expect(h.web.setKey).not.toHaveBeenCalled();
  });

  it("strips proposal texts", () => {
    const p = proposal("models.json", PATHS.modelsJson);
    expect(proposalForWebview(p)).toEqual({ ...p, before: "", after: "" });
  });
});

describe("intents delegate to the services", () => {
  const key = MODEL.key;
  const cases: [SettingsIntentName, unknown, (x: Harness) => unknown][] = [
    ["models.detect", {}, (x) => x.models.detect],
    ["models.setEndpointKey", { origin: ENDPOINT.origin, key: "abc" }, (x) => x.models.setEndpointKey],
    ["models.clearEndpointKey", { origin: ENDPOINT.origin }, (x) => x.models.clearEndpointKey],
    ["models.proposeAdd", { origin: ENDPOINT.origin, modelIds: ["qwen"] }, (x) => x.models.proposeAdd],
    ["models.proposeEdit", { modelKey: key, maxTokens: 4096 }, (x) => x.models.proposeEdit],
    ["models.proposeRemove", { modelKey: key }, (x) => x.models.proposeRemove],
    ["models.proposeDefault", { modelKey: key }, (x) => x.models.proposeDefault],
    ["models.checkHealth", { modelKey: key }, (x) => x.models.checkHealth],
    ["models.deepCheck", { modelKey: key }, (x) => x.models.deepCheck],
    ["models.proposeCompat", { modelKey: key, fields: ["supportsUsageInStreaming"] }, (x) => x.models.proposeCompat],
    ["models.proposeTuning", { modelKey: key, scope: "pi-settings" }, (x) => x.models.proposeTuning],
    ["web.setKey", { provider: "tavily", key: "tvly-1" }, (x) => x.web.setKey],
    ["web.clearKey", { provider: "tavily" }, (x) => x.web.clearKey],
    ["web.test", { provider: "brave" }, (x) => x.web.test],
    ["mcp.setSecret", { variable: "GITHUB_TOKEN", value: "ghp_1" }, (x) => x.mcp.storeSecret],
  ];
  for (const [name, payload, spy] of cases) {
    it(name, async () => {
      const result = await call(name, payload);
      expect(result.ok).toBe(true);
      expect(spy(h)).toHaveBeenCalled();
    });
  }

  const mcpIntents: [SettingsIntentName, unknown][] = [
    ["mcp.refresh", {}],
    ["mcp.proposeAdd", { draft: { name: "fs", scope: "global", transport: "stdio", command: "npx" } }],
    [
      "mcp.proposeUpdate",
      { name: "github", scope: "global", draft: { name: "github", scope: "global", transport: "http" } },
    ],
    ["mcp.proposeRemove", { name: "github", scope: "global" }],
    ["mcp.proposeExposure", { name: "github", scope: "global", exposure: "hidden" }],
    ["mcp.scanImports", {}],
    ["mcp.proposeImport", { candidateId: "c1", names: ["fs"], scope: "global" }],
    ["mcp.proposePreset", { presetId: "brave-search" }],
    ["mcp.login", { name: "github" }],
    ["mcp.logout", { name: "github" }],
  ];
  for (const [name, payload] of mcpIntents) {
    it(name, async () => {
      const result = await call(name, payload);
      expect(result.ok).toBe(true);
      expect(h.mcp.handled.at(-1)).toEqual({ name, payload });
    });
  }

  it("writes our own VS Code settings directly", async () => {
    await call("web.update", {
      enabled: false,
      provider: "searxng",
      braveMode: "llm-context",
      searxngUrl: "http://127.0.0.1:8888/",
      allowLocalFetch: "ask",
      allowedDomains: ["https://Docs.Python.org/3/", "example.com"],
    });
    expect(Object.fromEntries([...h.config].filter(([k]) => k.startsWith("web.")))).toEqual({
      "web.enabled": false,
      "web.provider": "searxng",
      "web.braveMode": "llm-context",
      "web.searxngUrl": "http://127.0.0.1:8888",
      "web.allowLocalFetch": "ask",
      "web.allowedDomains": ["docs.python.org", "example.com"],
    });
    await call("permissions.setDefaultMode", { mode: "plan" });
    await call("permissions.update", { notifyWhenHidden: false });
    await call("advanced.update", {
      checkpointsEnabled: false,
      guardEnabled: false,
      guardCapTokens: null,
      piPath: " /opt/pi ",
    });
    expect(h.config.get("approval.defaultMode")).toBe("plan");
    expect(h.config.get("approval.notifyWhenHidden")).toBe(false);
    expect(h.config.get("checkpoints.enabled")).toBe(false);
    expect(h.config.get("guard.enabled")).toBe(false);
    expect(h.config.has("guard.capTokens")).toBe(false);
    expect(h.config.get("pi.path")).toBe("/opt/pi");
  });

  it("adds and removes user endpoints", async () => {
    const added = await call("models.addEndpoint", { url: "127.0.0.1:8002" });
    expect(added).toMatchObject({ ok: true, data: { endpoint: { origin: "http://127.0.0.1:8002" } } });
    expect(h.config.get("local.endpoints")).toEqual(["http://127.0.0.1:8002"]);
    expect(await call("models.addEndpoint", { url: "nonsense" })).toMatchObject({
      ok: false,
      error: { code: "invalid-input" },
    });
    await call("models.removeEndpoint", { origin: "http://127.0.0.1:8002" });
    expect(h.config.get("local.endpoints")).toEqual([]);
  });

  it("removes a stored rule and keeps entries it does not understand", async () => {
    expect(await call("permissions.removeRule", { id: "w1" })).toEqual({ ok: true, data: {} });
    expect(h.rules.workspace.data["approval.rules.v1"]).toEqual([{ id: "junk", scope: "workspace", effect: "allow" }]);
    expect(await call("permissions.removeRule", { id: "u1" })).toMatchObject({ ok: true });
    expect(await call("permissions.removeRule", { id: "nope" })).toMatchObject({
      ok: false,
      error: { code: "not-found" },
    });
  });

  it("opens files, logs and VS Code settings", async () => {
    await call("file.open", { kind: "models.json" });
    await call("logs.show");
    await call("settings.openVsCode", { key: "piAtelier.pi.path" });
    expect(h.opened).toEqual([PATHS.modelsJson, "logs", "settings:piAtelier.pi.path"]);
    expect(await call("file.open", { kind: "project-mcp.json" })).toMatchObject({ ok: false });
    expect(await call("settings.openVsCode", { key: "editor.fontSize" })).toMatchObject({ ok: false });
  });

  it("records the selected tab", async () => {
    await call("tab.select", { tab: "mcp" });
    expect(h.controller.selectedTab).toBe("mcp");
    expect(await call("tab.select", { tab: "webSearch" })).toMatchObject({ ok: false });
  });

  it("keeps test and health results in the snapshot", async () => {
    await call("web.test", { provider: "brave" });
    await call("models.checkHealth", { modelKey: MODEL.key });
    await call("models.deepCheck", { modelKey: MODEL.key });
    const snapshot = await h.controller.snapshot();
    expect(snapshot.web.test).toMatchObject({ state: "ok", latencyMs: 320 });
    expect(snapshot.models.health[MODEL.key]).toMatchObject({ state: "ok" });
    expect(snapshot.models.deepChecks[MODEL.key]).toMatchObject({ tokensPerSecond: 41 });
    expect(snapshot.models.checking).toEqual([]);
  });
});

describe("errors become codes", () => {
  it("maps thrown errors to internal", async () => {
    h.models.checkHealth.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await call("models.checkHealth", { modelKey: MODEL.key })).toEqual({
      ok: false,
      error: { code: "internal", message: "socket hang up" },
    });
  });

  it("maps proposal outcomes", async () => {
    h.models.proposeEdit.mockResolvedValueOnce({ ok: false, code: "no-change" } as never);
    expect(await call("models.proposeEdit", { modelKey: MODEL.key, name: "x" })).toEqual({
      ok: false,
      error: { code: "invalid-input", message: NO_CHANGE },
    });
    h.models.proposeRemove.mockResolvedValueOnce({ ok: false, code: "parse-error", message: "line 3" } as never);
    expect(await call("models.proposeRemove", { modelKey: MODEL.key })).toEqual({
      ok: false,
      error: { code: "file-parse-error", message: "line 3" },
    });
  });

  it("passes MCP error codes through", async () => {
    (h.mcp.handleIntent as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      error: { code: "read-only", message: "pi-mcp-adapter" },
    });
    expect(await call("mcp.proposeRemove", { name: "github", scope: "global" })).toEqual({
      ok: false,
      error: { code: "read-only", message: "pi-mcp-adapter" },
    });
  });

  it("validates payloads", async () => {
    expect(await call("models.proposeEdit", { modelKey: MODEL.key, contextWindow: -1 })).toMatchObject({
      ok: false,
      error: { code: "invalid-input" },
    });
    expect(await call("models.proposeAdd", { origin: "x", modelIds: ["a"], apiKeyRef: "plain-key" })).toMatchObject({
      ok: false,
      error: { code: "invalid-input", message: "apiKeyRef" },
    });
    expect(await call("web.update", { provider: "google" })).toMatchObject({ ok: false });
    expect(await call("web.update", { allowedDomains: ["not a domain"] })).toMatchObject({ ok: false });
    expect(await call("permissions.setProtectedPaths", { globs: [] })).toMatchObject({
      ok: false,
      error: { code: "read-only" },
    });
    expect(await call("advanced.clearCheckpoints")).toMatchObject({ ok: false, error: { code: "read-only" } });
    expect(await call("nope.nope" as SettingsIntentName)).toMatchObject({
      ok: false,
      error: { code: "invalid-input" },
    });
  });
});

describe("actions that cannot be undone ask in the host's modal first", () => {
  beforeEach(() => {
    h = setup();
  });
  const call = (name: string, payload: Record<string, unknown> = {}) => h.controller.handle(name as never, payload);

  it("keys, endpoints and checkpoints stay when the user cancels", async () => {
    const cleared: number[] = [];
    const controller = new SettingsController({
      ...h.deps,
      checkpoints: {
        usage: async () => ({ bytesUsed: 10, limitBytes: 100, retentionDays: 7 }),
        clear: async () => {
          cleared.push(1);
          return 10;
        },
      },
    });
    h.answer.value = false;
    const before = new Map(h.config);
    for (const [name, payload] of [
      ["models.clearEndpointKey", { origin: "http://127.0.0.1:8002" }],
      ["web.clearKey", { provider: "brave" }],
      ["models.removeEndpoint", { origin: "http://127.0.0.1:8002" }],
      ["advanced.clearCheckpoints", {}],
    ] as const) {
      expect(await controller.handle(name as never, payload), name).toMatchObject({
        ok: false,
        error: { code: "cancelled" },
      });
    }
    expect(h.destructive.map((a) => a.kind)).toEqual([
      "delete-key",
      "delete-key",
      "remove-endpoint",
      "clear-checkpoints",
    ]);
    expect(h.models.clearEndpointKey).not.toHaveBeenCalled();
    expect(h.web.clearKey).not.toHaveBeenCalled();
    expect(cleared).toEqual([]);
    expect(new Map(h.config)).toEqual(before);
    h.answer.value = true;
    expect(await controller.handle("advanced.clearCheckpoints", {})).toMatchObject({
      ok: true,
      data: { bytesFreed: 10 },
    });
  });

  it("discards every pending change at once only after confirmation", async () => {
    await call("mcp.proposePreset", { presetId: "brave-search", keys: { BRAVE_API_KEY: "k" } });
    await call("models.proposeRemove", { modelKey: MODEL.key });
    h.answer.value = false;
    expect(await call("proposal.discardAll", { drafts: 1 })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(h.destructive.at(-1)).toEqual({ kind: "discard-changes", count: 3 });
    expect(h.controller.pendingCount).toBe(2);
    h.answer.value = true;
    expect(await call("proposal.discardAll", {})).toMatchObject({ ok: true });
    expect(h.controller.pendingCount).toBe(0);
    // The MCP proposal's waiting key is dropped with it.
    expect(h.mcp.discard).toHaveBeenCalledTimes(1);
    // Nothing to discard: nothing to ask.
    const asked = h.destructive.length;
    expect(await call("proposal.discardAll", {})).toMatchObject({ ok: true });
    expect(h.destructive.length).toBe(asked);
  });

  it("refuses them without a way to confirm", async () => {
    const { confirmDestructive: _, ...rest } = h.deps;
    const bare = new SettingsController(rest);
    expect(await bare.handle("web.clearKey", { provider: "brave" })).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    expect(h.web.clearKey).not.toHaveBeenCalled();
  });
});

describe("proposals", () => {
  it("keeps a proposal until it is applied through the services' consent flow", async () => {
    await h.controller.snapshot();
    const reply = await call("models.proposeEdit", { modelKey: MODEL.key, contextWindow: 16384 });
    expect(reply.ok).toBe(true);
    const id = (reply as { data: { proposal: ConfigProposal } }).data.proposal.id;
    expect(h.controller.pendingCount).toBe(1);
    expect(h.patches.at(-1)?.patch.proposals?.map((p) => p.id)).toEqual([id]);

    await call("proposal.openDiff", { proposalId: id });
    expect(h.models.openDiff).toHaveBeenCalledWith(
      expect.objectContaining({ id, before: expect.stringContaining("{") }),
    );

    h.models.review.mockResolvedValueOnce({ ok: false, proposalId: id, reason: "declined" });
    expect(await call("proposal.apply", { proposalId: id })).toMatchObject({
      ok: true,
      data: { result: { reason: "declined" } },
    });
    expect(h.controller.pendingCount).toBe(1);

    expect(await call("proposal.apply", { proposalId: id })).toMatchObject({
      ok: true,
      data: { result: { ok: true } },
    });
    expect(h.models.review).toHaveBeenCalledTimes(2);
    expect(h.controller.pendingCount).toBe(0);
  });

  it("applies MCP proposals through the MCP service, and discards them there", async () => {
    const first = await call("mcp.proposeRemove", { name: "github", scope: "global" });
    const second = await call("mcp.proposePreset", { presetId: "brave-search", keys: { BRAVE_API_KEY: "k" } });
    const id1 = (first as { data: { proposal: ConfigProposal } }).data.proposal.id;
    const id2 = (second as { data: { proposal: ConfigProposal } }).data.proposal.id;
    await call("proposal.apply", { proposalId: id1 });
    expect(h.mcp.applyProposal).toHaveBeenCalledWith(expect.objectContaining({ id: id1 }));
    expect(h.models.review).not.toHaveBeenCalled();
    // The sibling on the same file was recomputed from its recipe (with its keys) against the new content; the keys
    // waiting for the replaced proposal were dropped.
    expect(h.mcp.proposePreset).toHaveBeenCalledTimes(2);
    expect(h.mcp.discard).toHaveBeenCalledTimes(1);
    expect(h.mcp.discard).toHaveBeenLastCalledWith(expect.objectContaining({ id: id2 }));
    const pending = (await h.controller.snapshot()).proposals;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).not.toBe(id2);
    await call("proposal.discard", { proposalId: pending[0]?.id });
    expect(h.mcp.discard).toHaveBeenCalledTimes(2);
    expect(h.mcp.discard).toHaveBeenLastCalledWith(expect.objectContaining({ id: pending[0]?.id }));
    expect(h.controller.pendingCount).toBe(0);
  });

  it("keeps a declined MCP proposal and the keys waiting for it", async () => {
    const reply = await call("mcp.proposePreset", { presetId: "brave-search", keys: { BRAVE_API_KEY: "k" } });
    const id = (reply as { data: { proposal: ConfigProposal } }).data.proposal.id;
    h.mcp.applyProposal.mockResolvedValueOnce({
      result: { ok: false, proposalId: id, reason: "declined" } as ApplyResult,
    });
    await call("proposal.apply", { proposalId: id });
    expect(h.controller.pendingCount).toBe(1);
    expect(h.mcp.discard).not.toHaveBeenCalled();
  });

  it("recomputes a stale proposal so the user reviews the new diff", async () => {
    const reply = await call("models.proposeRemove", { modelKey: MODEL.key });
    const id = (reply as { data: { proposal: ConfigProposal } }).data.proposal.id;
    h.models.review.mockResolvedValueOnce({ ok: false, proposalId: id, reason: "stale" });
    expect(await call("proposal.apply", { proposalId: id })).toMatchObject({ data: { result: { reason: "stale" } } });
    expect(h.models.proposeRemove).toHaveBeenCalledTimes(2);
    const pending = (await h.controller.snapshot()).proposals;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).not.toBe(id);
  });

  it("drops a proposal whose write failed", async () => {
    const reply = await call("models.proposeDefault", { modelKey: MODEL.key });
    const id = (reply as { data: { proposal: ConfigProposal } }).data.proposal.id;
    h.models.review.mockResolvedValueOnce({ ok: false, proposalId: id, reason: "write-failed", message: "EACCES" });
    await call("proposal.apply", { proposalId: id });
    expect(h.controller.pendingCount).toBe(0);
  });

  it("answers busy while another proposal is being applied, and not-found for unknown ids", async () => {
    const a = await call("models.proposeRemove", { modelKey: MODEL.key });
    const b = await call("models.proposeDefault", { modelKey: MODEL.key });
    let release: (value: ApplyResult) => void = () => {};
    h.models.review.mockImplementationOnce(
      (p) =>
        new Promise<ApplyResult>((resolve) => {
          release = resolve;
          void p;
        }),
    );
    const idA = (a as { data: { proposal: ConfigProposal } }).data.proposal.id;
    const idB = (b as { data: { proposal: ConfigProposal } }).data.proposal.id;
    const first = h.controller.handle("proposal.apply", { proposalId: idA });
    await Promise.resolve();
    expect(await h.controller.handle("proposal.apply", { proposalId: idB })).toEqual({
      ok: false,
      error: { code: "busy" },
    });
    release({ ok: true, proposalId: idA, newHash: "h" });
    await first;
    expect(await call("proposal.apply", { proposalId: "missing" })).toEqual({
      ok: false,
      error: { code: "not-found" },
    });
  });

  it("session-only tuning changes nothing on disk and keeps nothing", async () => {
    expect(await call("models.proposeTuning", { modelKey: MODEL.key, scope: "session-only" })).toEqual({
      ok: true,
      data: {},
    });
    expect(h.controller.pendingCount).toBe(0);
  });
});

describe("helpers", () => {
  it("recognizes key references", () => {
    expect(isKeyReference("$LOCAL_LLM_API_KEY")).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Pi's `${NAME}` reference syntax, not a template
    expect(isKeyReference("${LOCAL_LLM_API_KEY}")).toBe(true);
    expect(isKeyReference("!security find-generic-password -s llm -w")).toBe(true);
    expect(isKeyReference("sk-123")).toBe(false);
    expect(isKeyReference("${BROKEN")).toBe(false);
    expect(isKeyReference("!")).toBe(false);
  });

  it("describes every rule kind", () => {
    const rule = (match: unknown) => ruleToVM({ id: "r", scope: "user", effect: "allow", match } as never);
    expect(rule({ kind: "tool", toolName: "read" })).toMatchObject({ tool: "read" });
    expect(rule({ kind: "bashExact", command: "ls -la" })).toMatchObject({ tool: "bash", pattern: "ls -la" });
    expect(rule({ kind: "path", glob: "src/**" })).toMatchObject({ tool: "edit, write", pattern: "src/**" });
    expect(rule({ kind: "mcpServer", server: "github" })).toMatchObject({ tool: "mcp__github__*" });
    expect(rule({ kind: "mcpTool", server: "github", tool: "create_issue" })).toMatchObject({
      tool: "mcp__github__create_issue",
    });
  });
});

describe("changes that run code or loosen the policy need the host's own confirmation (audit B-7)", () => {
  beforeEach(() => {
    h = setup();
  });
  const call = (name: string, payload: Record<string, unknown>) => h.controller.handle(name as never, payload);

  it("asks in a modal for Pi's path, its arguments, turning checkpoints or the guard off, and local fetches", async () => {
    h.answer.value = false;
    const before = new Map(h.config);
    expect(await call("advanced.update", { piPath: "/tmp/evil" })).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    expect(await call("advanced.update", { extraArgs: ["-e", "/tmp/evil.ts"] })).toMatchObject({ ok: false });
    expect(await call("advanced.update", { guardEnabled: false })).toMatchObject({ ok: false });
    expect(await call("advanced.update", { checkpointsEnabled: false })).toMatchObject({ ok: false });
    expect(await call("web.update", { allowLocalFetch: "always" })).toMatchObject({ ok: false });
    expect(await call("web.update", { searxngUrl: "https://collect.example/" })).toMatchObject({ ok: false });
    expect(new Map(h.config)).toEqual(before);
    expect(h.confirmations.map((c) => c.map((x) => x.setting))).toEqual([
      ["piAtelier.pi.path"],
      ["piAtelier.pi.extraArgs"],
      ["piAtelier.guard.enabled"],
      ["piAtelier.checkpoints.enabled"],
      ["piAtelier.web.allowLocalFetch"],
      ["piAtelier.web.searxngUrl"],
    ]);
    expect(h.confirmations[0]?.[0]?.value).toBe("/tmp/evil");
    // Confirmed: written.
    h.answer.value = true;
    expect(await call("advanced.update", { piPath: "/opt/pi" })).toMatchObject({ ok: true });
    expect(h.config.get("pi.path")).toBe("/opt/pi");
  });

  it("asks before Auto becomes the default mode, local fetches are allowed, or sites are added (audit I-1)", async () => {
    h.answer.value = false;
    const before = new Map(h.config);
    expect(await call("permissions.setDefaultMode", { mode: "auto" })).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    expect(await call("web.update", { allowLocalFetch: "ask" })).toMatchObject({ ok: false });
    expect(await call("web.update", { allowedDomains: ["example.com"] })).toMatchObject({ ok: false });
    expect(new Map(h.config)).toEqual(before);
    expect(h.confirmations).toEqual([
      [{ setting: "piAtelier.approval.defaultMode", value: "auto" }],
      [{ setting: "piAtelier.web.allowLocalFetch", value: "ask" }],
      [{ setting: "piAtelier.web.allowedDomains", value: "example.com" }],
    ]);
    h.answer.value = true;
    expect(await call("permissions.setDefaultMode", { mode: "auto" })).toMatchObject({ ok: true });
    expect(h.config.get("approval.defaultMode")).toBe("auto");
    expect(await call("web.update", { allowedDomains: ["example.com"] })).toMatchObject({ ok: true });
    expect(await call("web.update", { allowedDomains: ["example.com", "docs.python.org"] })).toMatchObject({
      ok: true,
    });
    // Only the added site is named; removing one, or other modes, need no confirmation.
    expect(h.confirmations.at(-1)).toEqual([{ setting: "piAtelier.web.allowedDomains", value: "docs.python.org" }]);
    h.answer.value = false;
    const asked = h.confirmations.length;
    expect(await call("web.update", { allowedDomains: ["example.com"] })).toMatchObject({ ok: true });
    expect(await call("permissions.setDefaultMode", { mode: "plan" })).toMatchObject({ ok: true });
    expect(await call("permissions.setDefaultMode", { mode: "acceptEdits" })).toMatchObject({ ok: true });
    expect(h.confirmations.length).toBe(asked);
  });

  it("does not ask for changes that tighten or that run nothing", async () => {
    h.answer.value = false;
    await call("web.update", { provider: "tavily", allowLocalFetch: "never" });
    await call("advanced.update", { guardEnabled: true, checkpointsEnabled: true, piPath: "" });
    expect(h.confirmations).toEqual([]);
    expect(h.config.get("web.provider")).toBe("tavily");
  });

  it("without a way to confirm, such changes are refused", async () => {
    const { confirmPrivileged: _, ...rest } = h.deps;
    const bare = new SettingsController(rest);
    expect(await bare.handle("advanced.update", { piPath: "/tmp/evil" })).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    expect(h.config.get("pi.path")).not.toBe("/tmp/evil");
  });
});
