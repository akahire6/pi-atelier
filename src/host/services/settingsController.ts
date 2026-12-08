// The settings webview's host side (docs/design/services.md §8, docs/design/webview.md §6.3): builds the
// `SettingsSnapshot` from the model, web and MCP services and the `piAtelier.*` settings, handles every settings
// intent by delegating to those services, and reports changes as `patch` messages.
//
// Free of `vscode`: every dependency is a port (`SettingsControllerDeps`); src/host/webview/settingsPanel.ts builds
// the real ones.
//
// Rules
//   - Files under Pi's agent dir change only through proposals. An intent computes a `ConfigProposal` (kept here
//     with the recipe that produced it); `proposal.apply` hands it to the services' consent flow (native diff +
//     modal Save, then write, validate, log). Nothing here writes those files.
//   - Proposal texts (`before` / `after`) never travel to the webview: they can contain literal keys. The webview
//     gets the summary; the diff is shown by the host (`proposal.openDiff`, and again by the consent dialog).
//   - Secrets go webview → host only (endpoint keys, web keys, MCP variables), straight into SecretStorage through
//     the services. They are never logged and never part of a snapshot or a reply.
//   - When a proposal is written, the other pending proposals for the same file are recomputed from their recipe
//     (they were computed against the old text). A proposal that went stale is recomputed the same way.
//   - `piAtelier.*` settings are ours and are written directly (user level).

import type { ApprovalRule } from "@shared/approval";
import { mcpToolName } from "@shared/mcp";
import { endpointKey, type ModelDeepCheck, type ModelHealth, type ModelKey } from "@shared/models";
import type { ApplyResult, ConfigFileKind, ConfigProposal } from "@shared/proposals";
import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol/common";
import {
  type AdvancedTab,
  type ConfigFileInfo,
  type McpTab,
  type ModelsTab,
  type PermissionRuleVM,
  type PermissionsTab,
  type PiInfo,
  SETTINGS_SCHEMA,
  type SettingsError,
  type SettingsHostMsg,
  type SettingsIntentName,
  type SettingsIntentRequest,
  type SettingsIntentResponse,
  type SettingsSnapshot,
  type SettingsTab,
  type WebKeyStatus,
  type WebTab,
  type WebTestResult,
  type WorkspaceInfo,
} from "@shared/protocol/settings";
import { WEB_PROVIDERS, type WebProviderId, type WebSettings } from "@shared/web";
import { APPROVAL_RULES_KEY, type KeyValueStore, type Logger } from "../ports";
import { parseStoredRules } from "../session/rules";
import { type ConfigFileSnapshot, readConfigFile as readConfigFileFromDisk } from "./config/apply";
import type { ProposalOutcome as McpProposalOutcome } from "./mcp/edits";
import { isMcpProposal, type McpIntentName, type McpIntentResult, settingsErrorFor } from "./mcp/intents";
import { isStorableVariableName, type McpSecretChoice } from "./mcp/secrets";
import type { McpApplyOutcome } from "./mcp/service";
import type { ProposalOutcome as ModelProposalOutcome } from "./models/generate";
import { readGuardSettings } from "./models/guardEnv";
import type { ModelServicesApi } from "./models/vscode";
import { normalizeDomains, normalizeHttpUrl } from "./web/settings";

// ---------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------

/** The model services (`activateModelServices(...).api`). */
export type ModelsPort = Pick<
  ModelServicesApi,
  | "paths"
  | "detect"
  | "endpoints"
  | "probe"
  | "setEndpointKey"
  | "clearEndpointKey"
  | "configured"
  | "proposeAdd"
  | "proposeEdit"
  | "proposeRemove"
  | "proposeDefault"
  | "proposeCompat"
  | "proposeTuning"
  | "tuning"
  | "checkHealth"
  | "deepCheck"
  | "review"
  | "openDiff"
>;

/** The web services (`activateWebServices(...)`). */
export interface WebPort {
  readSettings(): WebSettings;
  keyStatus(): Promise<Record<WebProviderId, WebKeyStatus>>;
  setKey(provider: WebProviderId, key: string): Promise<void>;
  clearKey(provider: WebProviderId): Promise<void>;
  test(provider?: WebProviderId): Promise<WebTestResult>;
}

/** The MCP services (`activateMcpServices(...).api` and its `service`). */
export interface McpPort {
  tab(): Promise<McpTab>;
  handleIntent<K extends McpIntentName>(name: K, payload: SettingsIntentRequest<K>): Promise<McpIntentResult<K>>;
  /** Consent (diff + modal), write, `pi mcp list` verification, rollback offer, session reload. */
  applyProposal(proposal: ConfigProposal): Promise<Pick<McpApplyOutcome, "result">>;
  /** `McpService.proposePreset` with the user's key choices (stored only when the proposal is applied). */
  proposePreset(presetId: string, choices: Record<string, McpSecretChoice | undefined>): Promise<McpProposalOutcome>;
  storeSecret(variable: string, value: string): Promise<void>;
  /** Forget a proposal that will not be applied (drops the secrets waiting for it). */
  discard(proposal: ConfigProposal): void;
  filePath(kind: "mcp.json" | "project-mcp.json"): string | undefined;
}

/** `piAtelier.*` settings. Keys are relative to the section (`web.provider`). */
export interface SettingsConfigPort {
  get(key: string): unknown;
  /** Writes the user-level value; `undefined` removes it. */
  update(key: string, value: unknown): Promise<void>;
}

/** Checkpoint storage (the checkpoints lane). Optional until it exists. */
export interface CheckpointsPort {
  usage(): Promise<{ bytesUsed: number; limitBytes: number; retentionDays: number }>;
  /** Deletes stored checkpoints; returns the bytes freed. */
  clear(): Promise<number>;
}

/** Something the settings view cannot undo, which the host confirms in a modal first. */
export type DestructiveAction =
  /** Every chat's checkpoints: no chat can restore code after this. */
  | { kind: "clear-checkpoints" }
  /** A saved model server address (`piAtelier.local.endpoints`). */
  | { kind: "remove-endpoint"; origin: string }
  /** A key in VS Code's secret storage, which is never shown again. `what`: the endpoint or the provider. */
  | { kind: "delete-key"; what: string }
  /** Every change waiting in the settings view (proposals and edits). */
  | { kind: "discard-changes"; count: number };

/** A settings change the host confirms in a modal before making it (security audit B-7). */
export interface PrivilegedChange {
  /** The `piAtelier.*` setting. */
  setting: string;
  /** The new value, as shown to the user. */
  value: string;
}

export interface SettingsControllerDeps {
  logger: Logger;
  /**
   * Asks the user in a modal dialog, which a script in the settings page cannot answer, before a change that runs
   * code or loosens the policy: Pi's path and extra arguments, turning off checkpoints or the output guard, local
   * fetches (ask or always), sites added to the allowed domains, the SearXNG address (security audit B-7), and Auto as
   * the default mode (I-1). Without it those changes are refused.
   */
  confirmPrivileged?(changes: readonly PrivilegedChange[]): Promise<boolean>;
  /** Asks in a modal before an action that cannot be undone. Without it those actions are refused. */
  confirmDestructive?(action: DestructiveAction): Promise<boolean>;
  /** VS Code display language. */
  locale: string;
  models: ModelsPort;
  web: WebPort;
  mcp: McpPort;
  config: SettingsConfigPort;
  pi(): Promise<PiInfo>;
  workspace(): WorkspaceInfo;
  /** Persisted approval rules (`approval.rules.v1`): workspaceState and globalState. */
  rules: { workspace: KeyValueStore; user: KeyValueStore };
  /** Always-confirm globs (read-only information). */
  protectedPaths(): string[];
  checkpoints?: CheckpointsPort;
  openFile(path: string): Promise<void>;
  showLogs(): void;
  /** Opens VS Code's settings editor at a `piAtelier.*` key. */
  openVsCodeSettings(key: string): Promise<void>;
  /** Reads a config file with its hash. Default: from disk. */
  readConfigFile?(path: string): Promise<ConfigFileSnapshot>;
  now?(): number;
}

// ---------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------

export type SettingsSection = Exclude<keyof SettingsSnapshot, "schema" | "rev" | "locale">;
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  "pi",
  "workspace",
  "models",
  "mcp",
  "web",
  "permissions",
  "advanced",
  "proposals",
];

export type SettingsResult<K extends SettingsIntentName> =
  | { ok: true; data: SettingsIntentResponse<K> }
  | { ok: false; error: SettingsError };

type AnyResult = { ok: true; data: unknown } | { ok: false; error: SettingsError };
type PatchMsg = Extract<SettingsHostMsg, { type: "patch" }>;

const PROPOSE_INTENTS = [
  "models.proposeAdd",
  "models.proposeEdit",
  "models.proposeRemove",
  "models.proposeDefault",
  "models.proposeCompat",
  "models.proposeTuning",
  "mcp.proposeAdd",
  "mcp.proposeUpdate",
  "mcp.proposeRemove",
  "mcp.proposeHomeCwd",
  "mcp.proposeExposure",
  "mcp.proposeImport",
  "mcp.proposePreset",
] as const;
type ProposeIntent = (typeof PROPOSE_INTENTS)[number];

interface Recipe {
  name: ProposeIntent;
  payload: unknown;
}

interface Pending {
  proposal: ConfigProposal;
  recipe: Recipe;
}

/** `SettingsError.message` when a proposal would change nothing (the webview says so instead of "invalid"). */
export const NO_CHANGE = "no-change";

const SETTINGS_KEYS = {
  endpoints: "local.endpoints",
  defaultMode: "approval.defaultMode",
  notifyWhenHidden: "approval.notifyWhenHidden",
  checkpointsEnabled: "checkpoints.enabled",
  piPath: "pi.path",
  piExtraArgs: "pi.extraArgs",
  piEnv: "pi.env",
  guardEnabled: "guard.enabled",
  guardCapTokens: "guard.capTokens",
  webEnabled: "web.enabled",
  webProvider: "web.provider",
  webBraveMode: "web.braveMode",
  webSearxngUrl: "web.searxngUrl",
  webAllowLocalFetch: "web.allowLocalFetch",
  webAllowedDomains: "web.allowedDomains",
} as const;

const SETTINGS_TABS: readonly SettingsTab[] = ["models", "mcp", "web", "permissions", "advanced"];
const UNTRUSTED_MODES: readonly PermissionMode[] = ["ask", "plan"];
const BRAVE_PRESET_ID = "brave-search";
const MAX_KEY_LENGTH = 8192;

// ---------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data };
}

function fail(code: SettingsError["code"], message?: string): { ok: false; error: SettingsError } {
  return { ok: false, error: { code, ...(message ? { message } : {}) } };
}

const EMPTY = {} as Record<string, never>;

/** A secret typed by the user: one line, no spaces, not empty. */
function isPlausibleSecret(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/\s/.test(value.trim()) && value.length <= MAX_KEY_LENGTH;
}

/** `$NAME`, `${NAME}` or `!command`: how Pi gets a key without the key being in the file. */
export function isKeyReference(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(text)) return !text.startsWith("${") || text.endsWith("}");
  return text.startsWith("!") && text.length > 1 && !/[\r\n]/.test(text);
}

/** The proposal as the webview sees it: no file texts (they can contain literal keys). */
export function proposalForWebview(proposal: ConfigProposal): ConfigProposal {
  return { ...proposal, before: "", after: "" };
}

function modelOutcomeError(outcome: Extract<ModelProposalOutcome, { ok: false }>): SettingsError {
  switch (outcome.code) {
    case "parse-error":
      return { code: "file-parse-error", ...(outcome.message ? { message: outcome.message } : {}) };
    case "not-found":
      return { code: "not-found", ...(outcome.message ? { message: outcome.message } : {}) };
    case "no-change":
      return { code: "invalid-input", message: NO_CHANGE };
    default:
      return { code: "invalid-input", ...(outcome.message ? { message: outcome.message } : {}) };
  }
}

function mcpError(error: SettingsError): SettingsError {
  return error.message === "nothing to change" ? { code: "invalid-input", message: NO_CHANGE } : error;
}

/** Display form of a stored approval rule. */
export function ruleToVM(rule: ApprovalRule): PermissionRuleVM {
  const base = { id: rule.id, scope: rule.scope, effect: rule.effect };
  const match = rule.match;
  switch (match.kind) {
    case "tool":
      return { ...base, tool: match.toolName };
    case "bashExact":
      return { ...base, tool: "bash", pattern: match.command };
    case "bashPrefix":
      return { ...base, tool: "bash", pattern: `${match.prefix} *` };
    case "path":
      return {
        ...base,
        tool: match.tools && match.tools.length > 0 ? match.tools.join(", ") : "edit, write",
        pattern: match.glob,
      };
    case "mcpServer":
      return { ...base, tool: `${mcpToolName(match.server, "")}*` };
    case "mcpTool":
      return { ...base, tool: mcpToolName(match.server, match.tool) };
    case "webDomain":
      return { ...base, tool: "web_fetch", pattern: `${match.domain}${match.pathPrefix ?? ""}` };
  }
}

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// ---------------------------------------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------------------------------------

export class SettingsController {
  private readonly deps: SettingsControllerDeps;
  private readonly listeners = new Set<(message: PatchMsg) => void>();
  private current: SettingsSnapshot | undefined;
  private rev = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly dirty = new Set<SettingsSection>();
  private flushScheduled = false;
  private disposed = false;

  private pending: Pending[] = [];
  private applying = false;
  private detecting: Promise<unknown> | undefined;
  private readonly checking = new Set<ModelKey>();
  private readonly health: Record<ModelKey, ModelHealth> = {};
  private readonly deepChecks: Record<ModelKey, ModelDeepCheck> = {};
  private readonly hiddenOrigins = new Set<string>();
  private webTest: WebTestResult | undefined;
  private lastTab: SettingsTab | undefined;

  constructor(deps: SettingsControllerDeps) {
    this.deps = deps;
  }

  /** The tab the user last selected (to reopen the panel where it was). */
  get selectedTab(): SettingsTab | undefined {
    return this.lastTab;
  }

  /** Number of proposals waiting for consent. */
  get pendingCount(): number {
    return this.pending.length;
  }

  /** Called with every patch, in revision order. */
  onDidChange(listener: (message: PatchMsg) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    for (const entry of this.pending) if (isMcpProposal(entry.proposal)) this.deps.mcp.discard(entry.proposal);
    this.pending = [];
  }

  /** A full snapshot with a new revision. Later patches follow from it. */
  snapshot(): Promise<SettingsSnapshot> {
    const run = this.queue.then(async () => {
      this.dirty.clear();
      const built = await this.buildSections(new Set(SETTINGS_SECTIONS), this.current);
      this.rev += 1;
      const snapshot: SettingsSnapshot = {
        schema: SETTINGS_SCHEMA,
        rev: this.rev,
        locale: this.deps.locale,
        pi: built.pi ?? this.fallbackPi(),
        workspace: built.workspace ?? this.deps.workspace(),
        models: built.models ?? emptyModels(),
        mcp: built.mcp ?? emptyMcp(),
        web: built.web ?? emptyWeb(),
        permissions: built.permissions ?? emptyPermissions(),
        advanced: built.advanced ?? emptyAdvanced(),
        proposals: built.proposals ?? [],
      };
      this.current = snapshot;
      return snapshot;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Something changed outside the controller: rebuild these sections and send a patch. */
  invalidate(sections: Iterable<SettingsSection>): void {
    if (this.disposed) return;
    for (const section of sections) this.dirty.add(section);
    if (!this.current || this.flushScheduled) return;
    this.flushScheduled = true;
    this.queue = this.queue
      .then(() => this.flush())
      .catch((error: unknown) => {
        this.deps.logger.warn(`[settings] refresh failed: ${errorMessage(error)}`);
      });
  }

  /** Resolves when every queued refresh has been sent (tests, and before disposing). */
  async idle(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      const queued = this.queue;
      await queued;
      if (queued === this.queue && !this.flushScheduled) return;
    }
  }

  private async flush(): Promise<void> {
    this.flushScheduled = false;
    const previous = this.current;
    if (!previous || this.dirty.size === 0 || this.disposed) return;
    const sections = new Set(this.dirty);
    this.dirty.clear();
    const built = await this.buildSections(sections, previous);
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(built)) {
      if (JSON.stringify(value) !== JSON.stringify(previous[key as SettingsSection])) patch[key] = value;
    }
    if (Object.keys(patch).length === 0) return;
    this.rev += 1;
    const typed = patch as PatchMsg["patch"];
    this.current = { ...previous, ...typed, rev: this.rev };
    const message: PatchMsg = { type: "patch", rev: this.rev, patch: typed };
    for (const listener of [...this.listeners]) {
      try {
        listener(message);
      } catch (error) {
        this.deps.logger.warn(`[settings] a patch listener failed: ${errorMessage(error)}`);
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Building
  // -------------------------------------------------------------------------------------------------------

  private async buildSections(
    sections: Set<SettingsSection>,
    previous: SettingsSnapshot | undefined,
  ): Promise<Partial<Pick<SettingsSnapshot, SettingsSection>>> {
    const out: Partial<Pick<SettingsSnapshot, SettingsSection>> = {};
    const attempt = async <S extends SettingsSection>(section: S, build: () => Promise<SettingsSnapshot[S]>) => {
      try {
        out[section] = await build();
      } catch (error) {
        this.deps.logger.warn(`[settings] could not read the ${section} settings: ${errorMessage(error)}`);
        if (previous) out[section] = previous[section];
      }
    };
    const needsMcp = sections.has("mcp") || (sections.has("web") && !previous);
    const mcpTask = needsMcp ? attempt("mcp", () => this.buildMcp()) : Promise.resolve();
    await Promise.all([
      sections.has("pi") ? attempt("pi", () => this.deps.pi()) : undefined,
      sections.has("workspace") ? attempt("workspace", async () => this.deps.workspace()) : undefined,
      sections.has("models") ? attempt("models", () => this.buildModels()) : undefined,
      mcpTask,
      sections.has("permissions") ? attempt("permissions", async () => this.buildPermissions()) : undefined,
      sections.has("advanced") ? attempt("advanced", () => this.buildAdvanced()) : undefined,
    ]);
    if (sections.has("web")) {
      const mcp = out.mcp ?? previous?.mcp;
      await attempt("web", () => this.buildWeb(mcp));
    }
    if (sections.has("proposals")) out.proposals = this.pending.map((entry) => proposalForWebview(entry.proposal));
    return out;
  }

  private fallbackPi(): PiInfo {
    return { found: false, supported: false, agentDir: "" };
  }

  private readFile(path: string): Promise<ConfigFileSnapshot> {
    return (this.deps.readConfigFile ?? readConfigFileFromDisk)(path);
  }

  /** Marks a file whose pending proposals were computed against older content. */
  private async withDiskState(info: ConfigFileInfo): Promise<ConfigFileInfo> {
    const related = this.pending.filter((entry) => entry.proposal.target.path === info.path);
    if (related.length === 0) return info;
    try {
      const { hash } = await this.readFile(info.path);
      const stale = related.some((entry) => entry.proposal.baseHash !== hash);
      return stale ? { ...info, changedOnDisk: true } : info;
    } catch {
      return info;
    }
  }

  private async readDefaultModel(): Promise<ModelsTab["defaultModel"]> {
    try {
      const paths = await this.deps.models.paths();
      const file = await this.readFile(paths.settingsJson);
      if (!file.exists) return undefined;
      const parsed: unknown = JSON.parse(file.text);
      if (!isRecord(parsed)) return undefined;
      const providerId = parsed.defaultProvider;
      const modelId = parsed.defaultModel;
      return typeof providerId === "string" && typeof modelId === "string" ? { providerId, modelId } : undefined;
    } catch {
      return undefined;
    }
  }

  private async buildModels(): Promise<ModelsTab> {
    const models = this.deps.models;
    const [configured, tuning, defaultModel] = await Promise.all([
      models.configured(),
      models.tuning().catch(() => []),
      this.readDefaultModel(),
    ]);
    const file = await this.withDiskState(configured.file);
    const endpoints = models
      .endpoints()
      .filter((endpoint) => !this.hiddenOrigins.has(endpointKey(endpoint.origin) ?? endpoint.origin))
      .map((endpoint) => {
        if (file.parseError) return endpoint;
        // After a write the probe result still lists the old providers: derive them from models.json instead.
        const key = endpointKey(endpoint.origin);
        const ids = [
          ...new Set(
            configured.models
              .filter((model) => model.baseUrl !== undefined && endpointKey(model.baseUrl) === key)
              .map((model) => model.providerId),
          ),
        ];
        return { ...endpoint, existingProviderIds: ids };
      });
    return {
      file,
      detecting: this.detecting !== undefined,
      endpoints,
      configured: configured.models,
      ...(defaultModel ? { defaultModel } : {}),
      health: { ...this.health },
      deepChecks: { ...this.deepChecks },
      tuning,
      checking: [...this.checking],
    };
  }

  private async buildMcp(): Promise<McpTab> {
    const tab = await this.deps.mcp.tab();
    const [userFile, projectFile] = await Promise.all([
      this.withDiskState(tab.userFile),
      this.withDiskState(tab.projectFile),
    ]);
    return { ...tab, userFile, projectFile };
  }

  private async buildWeb(mcp: McpTab | undefined): Promise<WebTab> {
    const settings = this.deps.web.readSettings();
    const keys = await this.deps.web.keyStatus();
    const braveInstalled = mcp?.presets.some((preset) => preset.id === BRAVE_PRESET_ID && preset.installed) ?? false;
    return {
      enabled: settings.enabled,
      provider: settings.provider,
      braveMode: settings.braveMode,
      ...(settings.searxngUrl ? { searxngUrl: settings.searxngUrl } : {}),
      allowLocalFetch: settings.allowLocalFetch,
      allowedDomains: [...settings.allowedDomains],
      keys,
      ...(this.webTest ? { test: this.webTest } : {}),
      duplicateOfMcpPreset: settings.enabled && braveInstalled,
    };
  }

  private availableModes(): PermissionMode[] {
    return this.deps.workspace().trusted ? [...PERMISSION_MODES] : [...UNTRUSTED_MODES];
  }

  private readRules(scope: "workspace" | "user"): ApprovalRule[] {
    if (scope === "workspace" && !this.deps.workspace().trusted) return [];
    const store = this.deps.rules[scope];
    try {
      return parseStoredRules(store.get<unknown>(APPROVAL_RULES_KEY), scope);
    } catch (error) {
      this.deps.logger.warn(`[settings] could not read the ${scope} approval rules: ${errorMessage(error)}`);
      return [];
    }
  }

  private buildPermissions(): PermissionsTab {
    const config = this.deps.config;
    return {
      defaultMode: oneOf(PERMISSION_MODES, config.get(SETTINGS_KEYS.defaultMode), "ask"),
      availableModes: this.availableModes(),
      rules: [...this.readRules("workspace"), ...this.readRules("user")].map(ruleToVM),
      protectedPaths: this.deps.protectedPaths(),
      // There is no setting for this yet: diffs open in the editor when the user asks.
      openDiffInEditor: "onRequest",
      notifyWhenHidden: config.get(SETTINGS_KEYS.notifyWhenHidden) !== false,
    };
  }

  private async buildAdvanced(): Promise<AdvancedTab> {
    const config = this.deps.config;
    const guard = readGuardSettings((key) => config.get(key));
    const env = config.get(SETTINGS_KEYS.piEnv);
    const usage = this.deps.checkpoints
      ? await this.deps.checkpoints.usage().catch(() => ({ bytesUsed: 0, limitBytes: 0, retentionDays: 0 }))
      : { bytesUsed: 0, limitBytes: 0, retentionDays: 0 };
    const piPath = config.get(SETTINGS_KEYS.piPath);
    return {
      piPath: typeof piPath === "string" ? piPath : "",
      extraArgs: stringList(config.get(SETTINGS_KEYS.piExtraArgs)),
      checkpoints: { enabled: config.get(SETTINGS_KEYS.checkpointsEnabled) !== false, ...usage },
      guard: { enabled: guard.enabled, ...(guard.capTokens > 0 ? { capTokens: guard.capTokens } : {}) },
      extraEndpoints: stringList(config.get(SETTINGS_KEYS.endpoints)),
      envNames: isRecord(env) ? Object.keys(env).sort() : [],
    };
  }

  // -------------------------------------------------------------------------------------------------------
  // Intents
  // -------------------------------------------------------------------------------------------------------

  /** Handles one intent. Never throws: failures become `SettingsError` codes. */
  async handle<K extends SettingsIntentName>(name: K, payload: unknown): Promise<SettingsResult<K>> {
    if (this.disposed) return fail("internal", "disposed") as SettingsResult<K>;
    const request = isRecord(payload) ? payload : {};
    this.deps.logger.debug(`[settings] ${name}`);
    try {
      return (await this.dispatch(name, request)) as SettingsResult<K>;
    } catch (error) {
      this.deps.logger.error(`[settings] ${name} failed: ${errorMessage(error)}`);
      return fail("internal", errorMessage(error)) as SettingsResult<K>;
    }
  }

  private async dispatch(name: SettingsIntentName, req: Record<string, unknown>): Promise<AnyResult> {
    if ((PROPOSE_INTENTS as readonly string[]).includes(name)) {
      return this.proposeAndKeep({ name: name as ProposeIntent, payload: req });
    }
    switch (name) {
      // ---- models -------------------------------------------------------------------------------------
      case "models.detect":
        return this.detect();
      case "models.addEndpoint": {
        if (!isNonEmptyString(req.url)) return fail("invalid-input", "url");
        const endpoint = await this.deps.models.probe(req.url);
        if (!endpoint) return fail("invalid-input", "not an http(s) URL or host:port");
        const saved = stringList(this.deps.config.get(SETTINGS_KEYS.endpoints));
        const key = endpointKey(endpoint.origin);
        if (!saved.some((entry) => endpointKey(entry) === key)) {
          await this.deps.config.update(SETTINGS_KEYS.endpoints, [...saved, endpoint.origin]);
        }
        this.hiddenOrigins.delete(key ?? endpoint.origin);
        this.invalidate(["models", "advanced"]);
        return ok({ endpoint });
      }
      case "models.removeEndpoint": {
        if (!isNonEmptyString(req.origin)) return fail("invalid-input", "origin");
        if (!(await this.confirmedDestructive({ kind: "remove-endpoint", origin: req.origin }))) {
          return fail("cancelled");
        }
        const key = endpointKey(req.origin) ?? req.origin;
        const saved = stringList(this.deps.config.get(SETTINGS_KEYS.endpoints));
        const kept = saved.filter((entry) => (endpointKey(entry) ?? entry) !== key);
        if (kept.length !== saved.length) await this.deps.config.update(SETTINGS_KEYS.endpoints, kept);
        this.hiddenOrigins.add(key);
        this.invalidate(["models", "advanced"]);
        return ok(EMPTY);
      }
      case "models.setEndpointKey": {
        if (!isNonEmptyString(req.origin)) return fail("invalid-input", "origin");
        if (!isPlausibleSecret(req.key)) return fail("invalid-input", "key");
        const endpoint = await this.deps.models.setEndpointKey(req.origin, req.key.trim());
        this.invalidate(["models"]);
        return endpoint ? ok({ endpoint }) : fail("not-found");
      }
      case "models.clearEndpointKey": {
        if (!isNonEmptyString(req.origin)) return fail("invalid-input", "origin");
        if (!(await this.confirmedDestructive({ kind: "delete-key", what: req.origin }))) return fail("cancelled");
        const endpoint = await this.deps.models.clearEndpointKey(req.origin);
        this.invalidate(["models"]);
        return endpoint ? ok({ endpoint }) : fail("not-found");
      }
      case "models.checkHealth": {
        if (!isNonEmptyString(req.modelKey)) return fail("invalid-input", "modelKey");
        const health = await this.deps.models.checkHealth(req.modelKey);
        this.health[req.modelKey] = health;
        this.invalidate(["models"]);
        return ok({ health });
      }
      case "models.deepCheck": {
        const key = req.modelKey;
        if (!isNonEmptyString(key)) return fail("invalid-input", "modelKey");
        if (this.checking.has(key)) return fail("busy");
        this.checking.add(key);
        this.invalidate(["models"]);
        try {
          const result = await this.deps.models.deepCheck(key);
          this.deepChecks[key] = result;
          return ok({ result });
        } finally {
          this.checking.delete(key);
          this.invalidate(["models"]);
        }
      }

      // ---- MCP ----------------------------------------------------------------------------------------
      case "mcp.refresh":
      case "mcp.scanImports":
      case "mcp.login":
      case "mcp.logout": {
        const result = await this.deps.mcp.handleIntent(name, req as never);
        this.invalidate(["mcp", "web"]);
        return result.ok ? result : { ok: false, error: mcpError(result.error) };
      }
      case "mcp.setSecret": {
        // Audit B-5: never a name that changes how Pi runs (NODE_OPTIONS, PIA_*, …).
        if (typeof req.variable !== "string" || !isStorableVariableName(req.variable)) {
          return fail("invalid-input", "variable");
        }
        if (!isPlausibleSecret(req.value)) return fail("invalid-input", "value");
        await this.deps.mcp.storeSecret(req.variable, req.value.trim());
        this.invalidate(["mcp", "web"]);
        return ok(EMPTY);
      }

      // ---- proposals ----------------------------------------------------------------------------------
      case "proposal.apply":
        return this.apply(req.proposalId);
      case "proposal.discard": {
        const entry = this.take(req.proposalId);
        if (!entry) return fail("not-found");
        if (isMcpProposal(entry.proposal)) this.deps.mcp.discard(entry.proposal);
        this.deps.logger.info(`[settings] discarded a proposed change to ${entry.proposal.target.path}`);
        this.invalidate(["proposals", ...this.sectionsFor(entry.proposal.target.kind)]);
        return ok(EMPTY);
      }
      case "proposal.discardAll": {
        // `drafts`: edits that live only in the view; they are dropped there once the host agreed.
        const drafts = isPositiveInt(req.drafts) ? req.drafts : 0;
        const count = this.pending.length + drafts;
        if (count === 0) return ok(EMPTY);
        if (!(await this.confirmedDestructive({ kind: "discard-changes", count }))) return fail("cancelled");
        const dropped = this.pending.splice(0);
        for (const entry of dropped) if (isMcpProposal(entry.proposal)) this.deps.mcp.discard(entry.proposal);
        if (dropped.length > 0) this.deps.logger.info(`[settings] discarded ${dropped.length} proposed change(s)`);
        this.invalidate([
          "proposals",
          ...new Set(dropped.flatMap((entry) => this.sectionsFor(entry.proposal.target.kind))),
        ]);
        return ok(EMPTY);
      }
      case "proposal.openDiff": {
        const entry = this.pending.find((p) => p.proposal.id === req.proposalId);
        if (!entry) return fail("not-found");
        await this.deps.models.openDiff(entry.proposal);
        return ok(EMPTY);
      }

      // ---- web ----------------------------------------------------------------------------------------
      case "web.update":
        return this.updateWeb(req);
      case "web.setKey": {
        const provider = req.provider;
        if (!isWebProvider(provider) || provider === "searxng") return fail("invalid-input", "provider");
        if (!isPlausibleSecret(req.key)) return fail("invalid-input", "key");
        await this.deps.web.setKey(provider, req.key.trim());
        this.invalidate(["web"]);
        return ok(EMPTY);
      }
      case "web.clearKey": {
        if (!isWebProvider(req.provider)) return fail("invalid-input", "provider");
        if (!(await this.confirmedDestructive({ kind: "delete-key", what: req.provider }))) return fail("cancelled");
        await this.deps.web.clearKey(req.provider);
        this.invalidate(["web"]);
        return ok(EMPTY);
      }
      case "web.test": {
        const provider = req.provider;
        if (!isWebProvider(provider)) return fail("invalid-input", "provider");
        this.webTest = { provider, state: "running", at: this.now() };
        this.invalidate(["web"]);
        try {
          const result = await this.deps.web.test(provider);
          this.webTest = result;
          return ok({ result });
        } catch (error) {
          this.webTest = { provider, state: "failed", at: this.now(), message: "network" };
          throw error;
        } finally {
          this.invalidate(["web"]);
        }
      }

      // ---- permissions --------------------------------------------------------------------------------
      case "permissions.setDefaultMode": {
        const mode = req.mode;
        if (typeof mode !== "string" || !(PERMISSION_MODES as readonly string[]).includes(mode)) {
          return fail("invalid-input", "mode");
        }
        if (!this.availableModes().includes(mode as PermissionMode)) return fail("untrusted-workspace");
        // Auto approves nothing itself: every new chat would run without asking (audit 2026-12-08, I-1).
        const loosens = mode === "auto" && this.deps.config.get(SETTINGS_KEYS.defaultMode) !== "auto";
        if (
          !(await this.confirmed(loosens ? [{ setting: `piAtelier.${SETTINGS_KEYS.defaultMode}`, value: mode }] : []))
        ) {
          return fail("cancelled");
        }
        await this.deps.config.update(SETTINGS_KEYS.defaultMode, mode);
        this.invalidate(["permissions"]);
        return ok(EMPTY);
      }
      case "permissions.removeRule":
        return this.removeRule(req.id);
      case "permissions.setProtectedPaths":
        // The always-confirm paths are built in (core.md §5); there is no setting to change them.
        return fail("read-only", "protected paths are built in");
      case "permissions.update": {
        if (req.openDiffInEditor !== undefined) return fail("read-only", "openDiffInEditor has no setting");
        if (req.notifyWhenHidden !== undefined) {
          if (typeof req.notifyWhenHidden !== "boolean") return fail("invalid-input", "notifyWhenHidden");
          await this.deps.config.update(SETTINGS_KEYS.notifyWhenHidden, req.notifyWhenHidden);
        }
        this.invalidate(["permissions"]);
        return ok(EMPTY);
      }

      // ---- advanced -----------------------------------------------------------------------------------
      case "advanced.update":
        return this.updateAdvanced(req);
      case "advanced.clearCheckpoints": {
        if (!this.deps.checkpoints) return fail("read-only", "checkpoints are not available");
        if (!(await this.confirmedDestructive({ kind: "clear-checkpoints" }))) return fail("cancelled");
        const bytesFreed = await this.deps.checkpoints.clear();
        this.deps.logger.info(`[settings] cleared checkpoints (${bytesFreed} bytes)`);
        this.invalidate(["advanced"]);
        return ok({ bytesFreed });
      }

      // ---- misc ---------------------------------------------------------------------------------------
      case "file.open": {
        const path = await this.filePath(req.kind);
        if (!path) return fail("invalid-input", "kind");
        const file = await this.readFile(path).catch(() => undefined);
        if (!file?.exists) return fail("not-found", path);
        await this.deps.openFile(path);
        return ok(EMPTY);
      }
      case "logs.show":
        this.deps.showLogs();
        return ok(EMPTY);
      case "tab.select": {
        if (typeof req.tab !== "string" || !(SETTINGS_TABS as readonly string[]).includes(req.tab)) {
          return fail("invalid-input", "tab");
        }
        this.lastTab = req.tab as SettingsTab;
        return ok(EMPTY);
      }
      case "settings.openVsCode": {
        const key = req.key;
        if (typeof key !== "string" || !/^piAtelier\.[A-Za-z0-9.]+$/.test(key)) return fail("invalid-input", "key");
        await this.deps.openVsCodeSettings(key);
        return ok(EMPTY);
      }
      default:
        return fail("invalid-input", `unknown intent ${String(name)}`);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private sectionsFor(kind: ConfigFileKind): SettingsSection[] {
    return kind === "mcp.json" || kind === "project-mcp.json" ? ["mcp", "web"] : ["models"];
  }

  private async filePath(kind: unknown): Promise<string | undefined> {
    switch (kind) {
      case "models.json":
        return (await this.deps.models.paths()).modelsJson;
      case "settings.json":
        return (await this.deps.models.paths()).settingsJson;
      case "mcp.json":
      case "project-mcp.json":
        return this.deps.mcp.filePath(kind);
      default:
        return undefined;
    }
  }

  private async detect(): Promise<AnyResult> {
    if (this.detecting) {
      await this.detecting;
      return ok({ endpoints: this.deps.models.endpoints() });
    }
    const run = this.deps.models.detect();
    this.detecting = run;
    this.invalidate(["models"]);
    try {
      const endpoints = await run;
      this.hiddenOrigins.clear();
      return ok({ endpoints });
    } finally {
      this.detecting = undefined;
      this.invalidate(["models"]);
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------------------------------------

  /** Computes a proposal (nothing is kept). `data` is the intent's reply with the full proposal. */
  private async compute(recipe: Recipe): Promise<AnyResult & { proposal?: ConfigProposal }> {
    const req = (isRecord(recipe.payload) ? recipe.payload : {}) as Record<string, unknown>;
    const models = this.deps.models;
    const fromModels = (outcome: ModelProposalOutcome): AnyResult & { proposal?: ConfigProposal } =>
      outcome.ok
        ? { ok: true, data: { proposal: outcome.proposal }, proposal: outcome.proposal }
        : { ok: false, error: modelOutcomeError(outcome) };
    switch (recipe.name) {
      case "models.proposeAdd": {
        if (!isNonEmptyString(req.origin)) return fail("invalid-input", "origin");
        if (!isStringArray(req.modelIds) || req.modelIds.length === 0) return fail("invalid-input", "modelIds");
        if (req.apiKeyRef !== undefined && !isKeyReference(req.apiKeyRef)) return fail("invalid-input", "apiKeyRef");
        let contextWindows: Record<string, number> | undefined;
        if (req.contextWindows !== undefined) {
          if (!isRecord(req.contextWindows) || !Object.values(req.contextWindows).every(isPositiveInt)) {
            return fail("invalid-input", "contextWindows");
          }
          contextWindows = req.contextWindows as Record<string, number>;
        }
        const result = await models.proposeAdd({
          origin: req.origin,
          modelIds: req.modelIds,
          ...(contextWindows ? { contextWindows } : {}),
          ...(isNonEmptyString(req.providerId) ? { providerId: req.providerId } : {}),
          ...(typeof req.apiKeyRef === "string" ? { apiKeyRef: req.apiKeyRef.trim() } : {}),
        });
        if (result.error) return { ok: false, error: modelOutcomeError({ ok: false, ...result.error }) };
        const data = {
          ...(result.proposal ? { proposal: result.proposal } : {}),
          missingContextWindow: result.missingContextWindow,
        };
        return { ok: true, data, ...(result.proposal ? { proposal: result.proposal } : {}) };
      }
      case "models.proposeEdit": {
        if (!isNonEmptyString(req.modelKey)) return fail("invalid-input", "modelKey");
        const changes: Parameters<ModelsPort["proposeEdit"]>[1] = {};
        if (req.contextWindow !== undefined) {
          if (!isPositiveInt(req.contextWindow)) return fail("invalid-input", "contextWindow");
          changes.contextWindow = req.contextWindow;
        }
        if (req.maxTokens !== undefined) {
          if (!isPositiveInt(req.maxTokens)) return fail("invalid-input", "maxTokens");
          changes.maxTokens = req.maxTokens;
        }
        if (req.name !== undefined) {
          if (typeof req.name !== "string") return fail("invalid-input", "name");
          changes.name = req.name;
        }
        if (req.reasoning !== undefined) {
          if (typeof req.reasoning !== "boolean") return fail("invalid-input", "reasoning");
          changes.reasoning = req.reasoning;
        }
        if (req.vision !== undefined) {
          if (typeof req.vision !== "boolean") return fail("invalid-input", "vision");
          changes.vision = req.vision;
        }
        return fromModels(await models.proposeEdit(req.modelKey, changes));
      }
      case "models.proposeRemove":
        if (!isNonEmptyString(req.modelKey)) return fail("invalid-input", "modelKey");
        return fromModels(await models.proposeRemove(req.modelKey));
      case "models.proposeDefault":
        if (!isNonEmptyString(req.modelKey)) return fail("invalid-input", "modelKey");
        return fromModels(await models.proposeDefault(req.modelKey));
      case "models.proposeCompat":
        if (!isNonEmptyString(req.modelKey)) return fail("invalid-input", "modelKey");
        if (!isStringArray(req.fields) || req.fields.length === 0) return fail("invalid-input", "fields");
        return fromModels(await models.proposeCompat(req.modelKey, req.fields));
      case "models.proposeTuning": {
        if (!isNonEmptyString(req.modelKey)) return fail("invalid-input", "modelKey");
        if (req.scope !== "pi-settings" && req.scope !== "session-only") return fail("invalid-input", "scope");
        const outcome = await models.proposeTuning(req.modelKey, req.scope);
        return outcome ? fromModels(outcome) : ok(EMPTY);
      }
      case "mcp.proposePreset": {
        if (!isNonEmptyString(req.presetId)) return fail("invalid-input", "presetId");
        if (req.keys !== undefined) {
          if (!isRecord(req.keys)) return fail("invalid-input", "keys");
          const choices: Record<string, McpSecretChoice> = {};
          for (const [variable, value] of Object.entries(req.keys)) {
            if (!isStorableVariableName(variable)) return fail("invalid-input", "keys");
            if (value === "" || value === undefined) continue;
            if (!isPlausibleSecret(value)) return fail("invalid-input", "keys");
            choices[variable] = { kind: "secret-storage", variable, value: value.trim() };
          }
          if (Object.keys(choices).length > 0) {
            const outcome = await this.deps.mcp.proposePreset(req.presetId, choices);
            return outcome.ok
              ? { ok: true, data: { proposal: outcome.proposal }, proposal: outcome.proposal }
              : { ok: false, error: mcpError(settingsErrorFor(outcome.error)) };
          }
        }
        return this.computeMcp(recipe.name, { presetId: req.presetId });
      }
      default:
        return this.computeMcp(recipe.name, req);
    }
  }

  private async computeMcp(
    name: Extract<ProposeIntent, `mcp.${string}`>,
    req: Record<string, unknown>,
  ): Promise<AnyResult & { proposal?: ConfigProposal }> {
    const result = await this.deps.mcp.handleIntent(name, req as never);
    if (!result.ok) return { ok: false, error: mcpError(result.error) };
    const data = result.data as { proposal?: ConfigProposal };
    return { ok: true, data, ...(data.proposal ? { proposal: data.proposal } : {}) };
  }

  /** Computes a proposal, keeps it with its recipe, and replies with it (without the file texts). */
  private async proposeAndKeep(recipe: Recipe): Promise<AnyResult> {
    const result = await this.compute(recipe);
    if (!result.ok) return result;
    const { proposal } = result;
    if (!proposal) return { ok: true, data: result.data };
    this.pending.push({ proposal, recipe });
    this.deps.logger.info(
      `[settings] prepared a change to ${proposal.target.path} (${proposal.summary.map((s) => s.code).join(", ")}); waiting for consent`,
    );
    this.invalidate(["proposals", ...this.sectionsFor(proposal.target.kind)]);
    return { ok: true, data: { ...(result.data as object), proposal: proposalForWebview(proposal) } };
  }

  private take(id: unknown): Pending | undefined {
    const index = this.pending.findIndex((entry) => entry.proposal.id === id);
    if (index < 0) return undefined;
    const [entry] = this.pending.splice(index, 1);
    return entry;
  }

  /** Recomputes a pending proposal from its recipe (the file changed). Returns the replacement or undefined. */
  private async recompute(entry: Pending): Promise<Pending | undefined> {
    try {
      const result = await this.compute(entry.recipe);
      if (result.ok && result.proposal) return { proposal: result.proposal, recipe: entry.recipe };
    } catch (error) {
      this.deps.logger.warn(`[settings] could not recompute a proposed change: ${errorMessage(error)}`);
    }
    return undefined;
  }

  private async apply(id: unknown): Promise<AnyResult> {
    const entry = this.pending.find((p) => p.proposal.id === id);
    if (!entry) return fail("not-found");
    if (this.applying) return fail("busy");
    this.applying = true;
    const { proposal } = entry;
    let result: ApplyResult;
    try {
      result = isMcpProposal(proposal)
        ? (await this.deps.mcp.applyProposal(proposal)).result
        : await this.deps.models.review(proposal);
    } finally {
      this.applying = false;
    }
    const index = this.pending.indexOf(entry);
    if (result.ok) {
      if (index >= 0) this.pending.splice(index, 1);
      await this.recomputeSiblings(proposal.target.path);
    } else if (result.reason === "stale") {
      // The file changed under the proposal: compute it again so the user can review the new diff. The new proposal
      // has its own pending secrets; the old one's are dropped.
      const fresh = await this.recompute(entry);
      const at = this.pending.indexOf(entry);
      if (at >= 0) {
        if (fresh) this.pending.splice(at, 1, fresh);
        else this.pending.splice(at, 1);
      } else if (fresh && isMcpProposal(fresh.proposal)) {
        this.deps.mcp.discard(fresh.proposal);
      }
      if (isMcpProposal(proposal)) this.deps.mcp.discard(proposal);
    } else if (result.reason !== "declined") {
      const at = this.pending.indexOf(entry);
      if (at >= 0) this.pending.splice(at, 1);
      if (isMcpProposal(proposal)) this.deps.mcp.discard(proposal);
    }
    this.invalidate(["proposals", ...this.sectionsFor(proposal.target.kind)]);
    return ok({ result });
  }

  private async recomputeSiblings(path: string): Promise<void> {
    const siblings = this.pending.filter((entry) => entry.proposal.target.path === path);
    for (const sibling of siblings) {
      const fresh = await this.recompute(sibling);
      // Replaced or gone, the old proposal's pending secrets are not needed (a replacement has its own).
      if (isMcpProposal(sibling.proposal)) this.deps.mcp.discard(sibling.proposal);
      const at = this.pending.indexOf(sibling);
      if (at < 0) {
        if (fresh && isMcpProposal(fresh.proposal)) this.deps.mcp.discard(fresh.proposal);
        continue;
      }
      if (fresh) this.pending.splice(at, 1, fresh);
      else this.pending.splice(at, 1);
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // VS Code settings
  // -------------------------------------------------------------------------------------------------------

  private async updateWeb(req: Record<string, unknown>): Promise<AnyResult> {
    const updates: [string, unknown][] = [];
    if (req.enabled !== undefined) {
      if (typeof req.enabled !== "boolean") return fail("invalid-input", "enabled");
      updates.push([SETTINGS_KEYS.webEnabled, req.enabled]);
    }
    if (req.provider !== undefined) {
      if (!isWebProvider(req.provider)) return fail("invalid-input", "provider");
      updates.push([SETTINGS_KEYS.webProvider, req.provider]);
    }
    if (req.braveMode !== undefined) {
      if (req.braveMode !== "web" && req.braveMode !== "llm-context") return fail("invalid-input", "braveMode");
      updates.push([SETTINGS_KEYS.webBraveMode, req.braveMode]);
    }
    if (req.searxngUrl !== undefined) {
      if (typeof req.searxngUrl !== "string") return fail("invalid-input", "searxngUrl");
      const url = req.searxngUrl.trim() === "" ? "" : normalizeHttpUrl(req.searxngUrl);
      if (url === undefined) return fail("invalid-input", "searxngUrl");
      updates.push([SETTINGS_KEYS.webSearxngUrl, url]);
    }
    if (req.allowLocalFetch !== undefined) {
      const policy = req.allowLocalFetch;
      if (policy !== "never" && policy !== "ask" && policy !== "always")
        return fail("invalid-input", "allowLocalFetch");
      updates.push([SETTINGS_KEYS.webAllowLocalFetch, policy]);
    }
    if (req.allowedDomains !== undefined) {
      if (!isStringArray(req.allowedDomains)) return fail("invalid-input", "allowedDomains");
      const domains = normalizeDomains(req.allowedDomains);
      const typed = req.allowedDomains.filter((d) => d.trim() !== "");
      if (domains.length < new Set(typed.map((d) => d.trim().toLowerCase())).size) {
        return fail("invalid-input", "allowedDomains");
      }
      updates.push([SETTINGS_KEYS.webAllowedDomains, domains]);
    }
    const privileged: PrivilegedChange[] = [];
    const url = updates.find(([key]) => key === SETTINGS_KEYS.webSearxngUrl)?.[1];
    if (typeof url === "string" && url !== "" && url !== this.deps.config.get(SETTINGS_KEYS.webSearxngUrl)) {
      privileged.push({ setting: `piAtelier.${SETTINGS_KEYS.webSearxngUrl}`, value: url });
    }
    // Fetching local addresses, or more sites without asking, loosens the web tools' policy (audit 2026-12-08, I-1).
    const fetchLevel = (policy: unknown) => (policy === "always" ? 2 : policy === "ask" ? 1 : 0);
    if (
      req.allowLocalFetch !== undefined &&
      fetchLevel(req.allowLocalFetch) > fetchLevel(this.deps.config.get(SETTINGS_KEYS.webAllowLocalFetch))
    ) {
      privileged.push({ setting: `piAtelier.${SETTINGS_KEYS.webAllowLocalFetch}`, value: String(req.allowLocalFetch) });
    }
    const domains = updates.find(([key]) => key === SETTINGS_KEYS.webAllowedDomains)?.[1];
    if (Array.isArray(domains)) {
      const current = new Set(stringList(this.deps.config.get(SETTINGS_KEYS.webAllowedDomains)));
      const added = (domains as string[]).filter((domain) => !current.has(domain));
      if (added.length > 0) {
        privileged.push({ setting: `piAtelier.${SETTINGS_KEYS.webAllowedDomains}`, value: added.join(", ") });
      }
    }
    if (!(await this.confirmed(privileged))) return fail("cancelled");
    for (const [key, value] of updates) await this.deps.config.update(key, value);
    this.invalidate(["web"]);
    return ok(EMPTY);
  }

  /** True when the user confirmed an action that cannot be undone in the host's modal. */
  private async confirmedDestructive(action: DestructiveAction): Promise<boolean> {
    const answer = (await this.deps.confirmDestructive?.(action)) ?? false;
    this.deps.logger.info(`[settings] ${answer ? "confirmed" : "declined"}: ${action.kind}`);
    return answer;
  }

  /** True when there is nothing to confirm, or the user confirmed in the host's modal (audit B-7). */
  private async confirmed(changes: readonly PrivilegedChange[]): Promise<boolean> {
    if (changes.length === 0) return true;
    const answer = (await this.deps.confirmPrivileged?.(changes)) ?? false;
    this.deps.logger.info(
      `[settings] ${answer ? "confirmed" : "declined"}: ${changes.map((c) => c.setting).join(", ")}`,
    );
    return answer;
  }

  private async updateAdvanced(req: Record<string, unknown>): Promise<AnyResult> {
    const updates: [string, unknown][] = [];
    if (req.piPath !== undefined) {
      if (typeof req.piPath !== "string") return fail("invalid-input", "piPath");
      updates.push([SETTINGS_KEYS.piPath, req.piPath.trim()]);
    }
    if (req.extraArgs !== undefined) {
      if (!isStringArray(req.extraArgs)) return fail("invalid-input", "extraArgs");
      updates.push([SETTINGS_KEYS.piExtraArgs, req.extraArgs]);
    }
    if (req.checkpointsEnabled !== undefined) {
      if (typeof req.checkpointsEnabled !== "boolean") return fail("invalid-input", "checkpointsEnabled");
      updates.push([SETTINGS_KEYS.checkpointsEnabled, req.checkpointsEnabled]);
    }
    if (req.guardEnabled !== undefined) {
      if (typeof req.guardEnabled !== "boolean") return fail("invalid-input", "guardEnabled");
      updates.push([SETTINGS_KEYS.guardEnabled, req.guardEnabled]);
    }
    if (req.guardCapTokens !== undefined) {
      const cap = req.guardCapTokens;
      if (cap !== null && !(typeof cap === "number" && Number.isSafeInteger(cap) && cap >= 0)) {
        return fail("invalid-input", "guardCapTokens");
      }
      updates.push([SETTINGS_KEYS.guardCapTokens, cap === null || cap === 0 ? undefined : cap]);
    }
    const privileged: PrivilegedChange[] = [];
    const current = (key: string) => this.deps.config.get(key);
    for (const [key, value] of updates) {
      if (key === SETTINGS_KEYS.piPath && value !== "" && value !== current(key)) {
        privileged.push({ setting: `piAtelier.${key}`, value: String(value) });
      } else if (key === SETTINGS_KEYS.piExtraArgs && JSON.stringify(value) !== JSON.stringify(current(key) ?? [])) {
        if ((value as string[]).length > 0)
          privileged.push({ setting: `piAtelier.${key}`, value: (value as string[]).join(" ") });
      } else if (
        (key === SETTINGS_KEYS.checkpointsEnabled || key === SETTINGS_KEYS.guardEnabled) &&
        value === false &&
        current(key) !== false
      ) {
        privileged.push({ setting: `piAtelier.${key}`, value: "false" });
      }
    }
    if (!(await this.confirmed(privileged))) return fail("cancelled");
    for (const [key, value] of updates) await this.deps.config.update(key, value);
    this.invalidate(["advanced", "permissions"]);
    return ok(EMPTY);
  }

  private async removeRule(id: unknown): Promise<AnyResult> {
    if (!isNonEmptyString(id)) return fail("invalid-input", "id");
    for (const scope of ["workspace", "user"] as const) {
      if (!this.readRules(scope).some((rule) => rule.id === id)) continue;
      const store = this.deps.rules[scope];
      const raw = store.get<unknown>(APPROVAL_RULES_KEY);
      // Keep entries we do not understand exactly as they are.
      const kept = Array.isArray(raw) ? raw.filter((item) => !(isRecord(item) && item.id === id)) : [];
      await store.set(APPROVAL_RULES_KEY, kept);
      this.deps.logger.info(`[settings] removed a ${scope} approval rule`);
      this.invalidate(["permissions"]);
      return ok(EMPTY);
    }
    return fail("not-found");
  }
}

function isWebProvider(value: unknown): value is WebProviderId {
  return typeof value === "string" && (WEB_PROVIDERS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------------
// Empty sections (before the first successful read)
// ---------------------------------------------------------------------------------------------------------

function emptyFile(kind: ConfigFileKind): ConfigFileInfo {
  return { kind, path: "", exists: false };
}

function emptyModels(): ModelsTab {
  return {
    file: emptyFile("models.json"),
    detecting: false,
    endpoints: [],
    configured: [],
    health: {},
    deepChecks: {},
    tuning: [],
    checking: [],
  };
}

function emptyMcp(): McpTab {
  return {
    userFile: emptyFile("mcp.json"),
    projectFile: emptyFile("project-mcp.json"),
    servers: [],
    validationErrors: [],
    status: { state: "never", errors: [] },
    importCandidates: [],
    presets: [],
  };
}

function emptyWeb(): WebTab {
  const none: WebKeyStatus = { set: false, source: null };
  return {
    enabled: true,
    provider: "brave",
    braveMode: "web",
    allowLocalFetch: "never",
    allowedDomains: [],
    keys: { brave: none, tavily: none, exa: none, searxng: none },
    duplicateOfMcpPreset: false,
  };
}

function emptyPermissions(): PermissionsTab {
  return {
    defaultMode: "ask",
    availableModes: [...UNTRUSTED_MODES],
    rules: [],
    protectedPaths: [],
    openDiffInEditor: "onRequest",
    notifyWhenHidden: true,
  };
}

function emptyAdvanced(): AdvancedTab {
  return {
    piPath: "",
    extraArgs: [],
    checkpoints: { enabled: true, bytesUsed: 0, limitBytes: 0, retentionDays: 0 },
    guard: { enabled: true },
    extraEndpoints: [],
    envNames: [],
  };
}
