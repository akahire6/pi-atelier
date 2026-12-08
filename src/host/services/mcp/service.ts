// MCP management: the operations behind the `piAtelier.manageMcp` commands and the settings webview's MCP
// tab. Free of `vscode`; every dependency is injected (see ports.ts).
//
// Writes follow diff → consent → write → log → verify (services.md §2, §6.2):
//   1. a `ConfigProposal` is computed by edits.ts,
//   2. `apply` asks for consent (diff + Save / Cancel), writes with the hash check and a backup,
//   3. runs `pi mcp list --json` and offers a rollback when Pi reports configuration errors in that file,
//   4. only then tells the integrator to reload sessions (`onDidWrite`, follow-up `reload-session`) — after a
//      rollback as well, so no session keeps the rejected file. When the variables sessions get from
//      SecretStorage changed (a stored key, or an enabled server that refers to one), the follow-up is
//      `restart-session`: Pi reads its environment only when it starts.
// Storing or deleting a variable outside a write fires `onDidChangeLaunchEnv` when sessions need a restart.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { storableEnvName } from "@shared/env";
import {
  defaultExposureFor,
  type ImportedMcpServer,
  type McpExposureDefault,
  type McpScope,
  type McpServerConfig,
  type McpValidationError,
  toEnvName,
} from "@shared/mcp";
import type { ApplyResult, ConfigProposal, ProposalFollowUp } from "@shared/proposals";
import type { McpImportCandidate, McpServerDraft, McpTab } from "@shared/protocol/settings";
import type { Logger } from "../../ports";
import {
  draftToEntry,
  type EditContext,
  type McpProposalError,
  NEW_ENTRY_EXPOSURE,
  type NewServer,
  type ProposalOutcome,
  proposeAddServers,
  proposeHomeCwd as proposeHomeCwdEdit,
  proposeRemoveServer,
  proposeServerSettings,
  proposeUpdateServer,
  type ServerSettingsPatch,
  serverNames,
  withHomeCwd,
} from "./edits";
import {
  findEquivalentServer,
  type ImportScanEnv,
  mentionsFolder,
  readIfFile,
  reconvertWithUrlOverrides,
  type ScannedCandidate,
  scanImportCandidates,
  toCandidateVM,
} from "./importScan";
import { type McpSignInOutcome, signInMcpServer } from "./login";
import type { McpConfigIo, McpPiCli, McpSecretStore } from "./ports";
import { findPreset, presetEntry } from "./presets";
import {
  buildConfigView,
  type McpConfigView,
  type McpFileKind,
  type McpFileView,
  parseMcpFile,
  unreadableMcpFile,
} from "./read";
import { detectMcpReplacement, type McpReplacement } from "./replacement";
import {
  buildLaunchEnv,
  isStorableVariableName,
  literalValueKeys,
  type McpSecretChoice,
  resolveSecretChoice,
  unescapeLiteralFromPi,
} from "./secrets";
import { errorsCausedByWrite, findListServer, type McpStatusResult, runMcpList } from "./status";
import { readProjectTrust } from "./trust";
import { buildMcpTab, type McpStatusState } from "./view";

export interface McpServiceDeps {
  /** File access, minimal edits and the consent dialog (diff + Save / Cancel). */
  io: McpConfigIo;
  cli: McpPiCli;
  secrets: McpSecretStore;
  logger: Logger;
  /** Pi's agent directory (`~/.pi/agent` unless overridden). */
  agentDir(): string;
  /** The workspace folder whose project file and trust apply (multi-root: the focused chat's), if any. */
  workspaceFolder(): string | undefined;
  homeDir: string;
  platform: NodeJS.Platform;
  /** `%APPDATA%` on Windows, VS Code's `User` folder: where other clients keep their configuration. */
  importEnv?: Pick<ImportScanEnv, "appData" | "vscodeUserDir">;
  /** VS Code Workspace Trust: project files are not edited in an untrusted workspace. */
  isWorkspaceTrusted(): boolean;
  /** Whether Pi gets this variable without us (process or login-shell environment, `piAtelier.pi.env`). */
  hasEnvironmentVariable(name: string): boolean;
  /** Context window of the active model, for exposure recommendations. */
  contextWindow?(): number | undefined;
  now?(): number;
  newId?(): string;
  /** Reads a small text file outside Pi's config files (settings.json for adapter detection). */
  readTextFile?(file: string): string | undefined;
  listDirectory?(dir: string): string[];
}

/** What the user should be offered for a newly added server once its tools are known (services.md §6.8). */
export interface ExposureRecommendation {
  name: string;
  scope: McpScope;
  tools: string[];
  recommendation: McpExposureDefault;
}

export interface McpApplyOutcome {
  result: ApplyResult;
  /** The `pi mcp list --json` run after the write. */
  status?: McpStatusResult;
  /** Pi's configuration errors about the written file. */
  verifyErrors: string[];
  rolledBack: boolean;
  recommendations: ExposureRecommendation[];
}

export interface McpApplyHooks {
  /** Pi reported errors about the written file: roll back from the backup? */
  confirmRollback?(errors: string[]): Promise<boolean>;
  /** Skip the `pi mcp list` verification (exposure-only changes cannot break a connection). */
  skipVerify?: boolean;
  /** The user already accepted the diff (settings webview): write without the modal dialog. */
  consented?: boolean;
}

export interface McpWriteEvent {
  proposal: ConfigProposal;
  followUp: ProposalFollowUp[];
  /** The write was rolled back: sessions reload to drop anything they read from the rejected file. */
  rolledBack?: boolean;
}

export interface ImportRequest {
  candidateId: string;
  /** Pi names (or the original names) of the servers to import. */
  names: string[];
  scope: McpScope;
  /** Original name → streamable-HTTP URL for servers skipped as SSE. */
  urlOverrides?: Record<string, string>;
  /** Per server, per `env` / header key: what to do with a value (move a literal to SecretStorage…). */
  valueChoices?: Record<string, { env?: Record<string, McpValueChoice>; headers?: Record<string, McpValueChoice> }>;
  /** Values for variables the imported entries refer to (VS Code `${input:…}`), stored when the import is applied. */
  secrets?: { variable: string; value: string }[];
}

/** A secret choice, or "move the literal that is already there into SecretStorage under this variable". */
export type McpValueChoice = McpSecretChoice | { kind: "move-to-secret-storage"; variable: string };

export interface ImportOutcome {
  outcome?: ProposalOutcome;
  /** Servers that cannot be imported (skipped by the converter, already configured, invalid). */
  errors: McpValidationError[];
  /** Imported name → original name (after de-duplication against the target file). */
  renamed: Record<string, string>;
}

type Listener<T> = (value: T) => void;

class Emitter<T> {
  private readonly listeners = new Set<Listener<T>>();
  on(listener: Listener<T>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  fire(value: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(value);
      } catch {
        // A listener's failure must not break the others.
      }
    }
  }
}

/** A fingerprint of variables and their values (never logged or shown). */
function envKey(env: Record<string, string>): string {
  const sorted = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class McpService {
  private readonly deps: McpServiceDeps;
  private statusResult: McpStatusResult | undefined;
  /** Where the last `pi mcp list` ran: its result is about that folder's project servers. */
  private statusCwd: string | undefined;
  private statusState: McpStatusState = "never";
  private running: Promise<McpStatusResult> | undefined;
  private candidates = new Map<string, ScannedCandidate>();
  private readonly pendingSecrets = new Map<string, { variable: string; value: string }[]>();
  private sessionReplacement: McpReplacement | null | undefined;
  private readonly changed = new Emitter<void>();
  private readonly written = new Emitter<McpWriteEvent>();
  private readonly launchEnvChanged = new Emitter<void>();
  /** Fingerprint of the variables the last session launch got (`getLaunchEnv`); undefined before any launch. */
  private sessionEnvKey: string | undefined;
  private counter = 0;

  constructor(deps: McpServiceDeps) {
    this.deps = deps;
  }

  // -------------------------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------------------------

  /** Something shown in the MCP tab changed (files written, status refreshed, candidates scanned). */
  onDidChange(listener: () => void): () => void {
    return this.changed.on(listener);
  }

  /**
   * A configuration file was written and Pi accepted it (or the write was rolled back): sessions should act on
   * `followUp` (the bridge op `reload`, or a restart when their variables changed).
   */
  onDidWrite(listener: (event: McpWriteEvent) => void): () => void {
    return this.written.on(listener);
  }

  /**
   * A variable stored in SecretStorage changed and running sessions have the old environment: restart them (Pi
   * reads `${VAR}` from its environment, which is fixed when it starts).
   */
  onDidChangeLaunchEnv(listener: () => void): () => void {
    return this.launchEnvChanged.on(listener);
  }

  // -------------------------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------------------------

  userFilePath(): string {
    return path.join(this.deps.agentDir(), "mcp.json");
  }

  projectFilePath(): string | undefined {
    const folder = this.deps.workspaceFolder();
    return folder ? path.join(folder, ".pi", "mcp.json") : undefined;
  }

  /**
   * Reads both files and merges them like Pi. Connects to nothing. In an untrusted workspace the project's file is not
   * read at all (security audit 2026-12-08, S-2); a file that cannot be read is reported, not thrown, so a session
   * still starts.
   */
  async load(): Promise<McpConfigView> {
    const userPath = this.userFilePath();
    const projectPath = this.deps.isWorkspaceTrusted() ? this.projectFilePath() : undefined;
    const user = await this.readFile("mcp.json", userPath);
    const project = projectPath ? await this.readFile("project-mcp.json", projectPath) : undefined;
    const folder = this.deps.workspaceFolder();
    // A project counts as trusted only when both VS Code and Pi trust it (audit B-3).
    const trust = !folder
      ? { trusted: null }
      : this.deps.isWorkspaceTrusted()
        ? readProjectTrust(this.deps.agentDir(), folder)
        : { trusted: false };
    if ("error" in trust && trust.error) this.deps.logger.warn(`mcp: cannot read trust.json: ${trust.error}`);
    return buildConfigView(user, project, trust.trusted);
  }

  private async readFile(kind: McpFileKind, file: string): Promise<McpFileView> {
    try {
      return parseMcpFile(kind, await this.deps.io.read(file));
    } catch (error) {
      this.deps.logger.warn(`mcp: cannot read ${file}: ${errorMessage(error)}`);
      return unreadableMcpFile(kind, file, errorMessage(error));
    }
  }

  /** Whether sessions use something other than Pi's built-in MCP (the UI is then read-only). */
  replacement(view?: McpConfigView): McpReplacement | undefined {
    if (this.sessionReplacement) return this.sessionReplacement;
    if (this.sessionReplacement === null) return undefined;
    const read = this.deps.readTextFile ?? readIfFile;
    const list = this.deps.listDirectory ?? listDirectory;
    const agentDir = this.deps.agentDir();
    const folder = this.deps.workspaceFolder();
    const trusted = view?.projectTrust === true;
    return detectMcpReplacement({
      userSettings: read(path.join(agentDir, "settings.json")),
      userExtensionEntries: list(path.join(agentDir, "extensions")),
      ...(folder && trusted
        ? {
            projectSettings: read(path.join(folder, ".pi", "settings.json")),
            projectExtensionEntries: list(path.join(folder, ".pi", "extensions")),
          }
        : {}),
    });
  }

  /**
   * What a running session reported (`get_commands`): a replacement, null for "built-in `/mcp` present", or
   * undefined to fall back to static detection.
   */
  setSessionReplacement(replacement: McpReplacement | null | undefined): void {
    const before = JSON.stringify(this.sessionReplacement);
    this.sessionReplacement = replacement;
    if (JSON.stringify(replacement) !== before) this.changed.fire();
  }

  /** Whether Pi gets this variable (stored by us, or from the environment). */
  hasVariable(name: string): boolean {
    return this.deps.secrets.names().includes(name) || this.deps.hasEnvironmentVariable(name);
  }

  async tab(): Promise<McpTab> {
    const view = await this.load();
    const replacement = this.replacement(view);
    const contextWindow = this.deps.contextWindow?.();
    // A status checked in another folder (multi-root: the focused chat changed) is not this folder's.
    const status = this.statusCwd === this.cwd() ? this.statusResult : undefined;
    return buildMcpTab({
      view,
      projectPathFallback: this.projectFilePath() ?? path.join(".pi", "mcp.json"),
      statusState: status || this.statusState === "refreshing" ? this.statusState : "never",
      ...(status ? { status } : {}),
      candidates: [...this.candidates.values()].map(toCandidateVM),
      ...(replacement ? { replacement } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      hasVariable: (name) => this.hasVariable(name),
    });
  }

  get status(): McpStatusResult | undefined {
    return this.statusResult;
  }

  get statusRunning(): boolean {
    return this.running !== undefined;
  }

  // -------------------------------------------------------------------------------------------
  // Status (on demand only: `pi mcp list` connects to every enabled server)
  // -------------------------------------------------------------------------------------------

  /**
   * Where Pi's MCP commands run. Not in an untrusted workspace: Pi would load that folder's `.pi/mcp.json` and start
   * its servers whenever its own trust.json trusts the folder or a parent (security audit B-3).
   */
  private cwd(): string {
    if (!this.deps.isWorkspaceTrusted()) return this.deps.homeDir;
    return this.deps.workspaceFolder() ?? this.deps.homeDir;
  }

  /** Runs `pi mcp list --json`. Concurrent calls share one run. */
  refreshStatus(): Promise<McpStatusResult> {
    if (this.running) return this.running;
    this.statusState = "refreshing";
    this.changed.fire();
    const run = (async () => {
      const env = await this.variablesForPi().catch(() => ({}));
      const cwd = this.cwd();
      const result = await runMcpList(this.deps.cli, { cwd, env }, this.deps.now ?? Date.now);
      this.statusResult = result;
      this.statusCwd = cwd;
      this.statusState = result.ok ? "done" : "failed";
      if (result.ok) {
        const failed = result.list.servers.filter((s) => s.enabled && s.state !== "connected").map((s) => s.name);
        this.deps.logger.info(
          `mcp: status of ${result.list.servers.length} server(s)` +
            (failed.length > 0 ? `; not connected: ${failed.join(", ")}` : "") +
            (result.list.errors.length > 0 ? `; ${result.list.errors.length} configuration error(s)` : ""),
        );
      } else {
        this.deps.logger.warn(`mcp: pi mcp list failed (${result.failure}): ${result.detail}`);
      }
      return result;
    })().finally(() => {
      this.running = undefined;
      this.changed.fire();
    });
    this.running = run;
    return run;
  }

  // -------------------------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------------------------

  private editContext(): EditContext {
    return {
      edit: (text, jsonPath, value) => this.deps.io.edit(text, jsonPath, value),
      now: () => (this.deps.now ?? Date.now)(),
      newId: () => this.deps.newId?.() ?? `mcp-${Date.now().toString(36)}-${(++this.counter).toString(36)}`,
    };
  }

  /** The file a scope writes to, or the reason it cannot be written. */
  private writable(view: McpConfigView, scope: McpScope): McpFileView | McpProposalError {
    const replacement = this.replacement(view);
    if (replacement) return { kind: "read-only", replacedBy: replacement.name };
    if (scope === "global") return view.user;
    if (!this.deps.workspaceFolder()) return { kind: "no-workspace" };
    if (!this.deps.isWorkspaceTrusted()) return { kind: "untrusted-workspace" };
    return view.project ?? { kind: "no-workspace" };
  }

  private otherNames(view: McpConfigView, scope: McpScope): string[] {
    // Project entries must not clash with user-level ones (a same name replaces, which is allowed).
    return scope === "project" ? serverNames(view.user) : [];
  }

  async proposeAdd(draft: McpServerDraft): Promise<ProposalOutcome> {
    const view = await this.load();
    const file = this.writable(view, draft.scope);
    if (!("snapshot" in file)) return { ok: false, error: file };
    const entry = withHomeCwd(
      draft.name,
      draftToEntry(draft, undefined, { defaultExposure: NEW_ENTRY_EXPOSURE }),
      draft.scope,
    );
    return guard(() =>
      proposeAddServers(
        file,
        [{ name: draft.name, entry }],
        { kind: "add-mcp-server", otherNames: this.otherNames(view, draft.scope) },
        this.editContext(),
      ),
    );
  }

  /** Adds entries given as `mcpServers` JSON (pasted by the user). Entries without `exposure` get `hidden`. */
  async proposeAddEntries(servers: NewServer[], scope: McpScope): Promise<ProposalOutcome> {
    const view = await this.load();
    const file = this.writable(view, scope);
    if (!("snapshot" in file)) return { ok: false, error: file };
    const entries = servers.map(({ name, entry }) => ({
      name,
      entry: withHomeCwd(
        name,
        entry.exposure === undefined ? { ...entry, exposure: NEW_ENTRY_EXPOSURE } : entry,
        scope,
      ),
    }));
    return guard(() =>
      proposeAddServers(
        file,
        entries,
        {
          kind: entries.length > 1 ? "import-mcp-servers" : "add-mcp-server",
          otherNames: this.otherNames(view, scope),
        },
        this.editContext(),
      ),
    );
  }

  async proposeUpdate(name: string, scope: McpScope, draft: McpServerDraft): Promise<ProposalOutcome> {
    const view = await this.load();
    const file = this.writable(view, scope);
    if (!("snapshot" in file)) return { ok: false, error: file };
    return guard(() =>
      proposeUpdateServer(file, name, draft, { otherNames: this.otherNames(view, scope) }, this.editContext()),
    );
  }

  async proposeRemove(name: string, scope: McpScope): Promise<ProposalOutcome> {
    const view = await this.load();
    const file = this.writable(view, scope);
    if (!("snapshot" in file)) return { ok: false, error: file };
    return guard(() => proposeRemoveServer(file, name, this.editContext()));
  }

  /**
   * Enable / disable, exposure, per-tool exposure. With scope `project` and a user-level server that the
   * project file does not define, an override entry is created ("only in this project").
   */
  async proposeSettings(name: string, scope: McpScope, patch: ServerSettingsPatch): Promise<ProposalOutcome> {
    const view = await this.load();
    const file = this.writable(view, scope);
    if (!("snapshot" in file)) return { ok: false, error: file };
    const userEntry = view.user.json?.mcpServers;
    const base = isRecord(userEntry) ? userEntry[name] : undefined;
    const baseConfig = view.servers.find((s) => s.name === name && s.scope === "global")?.config;
    return guard(() =>
      proposeServerSettings(
        file,
        name,
        patch,
        {
          createOverride: scope === "project" && isRecord(base),
          ...(scope === "project" && baseConfig ? { baseConfig } : {}),
        },
        this.editContext(),
      ),
    );
  }

  /**
   * `cwd: "~"` for a user-level server that a package runner would start in each session's folder (the MCP tab flags
   * those: `McpServerVM.packageRunner`).
   */
  async proposeHomeCwd(name: string): Promise<ProposalOutcome> {
    const view = await this.load();
    const file = this.writable(view, "global");
    if (!("snapshot" in file)) return { ok: false, error: file };
    return guard(() => proposeHomeCwdEdit(file, name, this.editContext()));
  }

  /** The Brave Search preset (or another) with the user's key choices. Secrets are stored only when applied. */
  async proposePreset(
    presetId: string,
    choices: Record<string, McpSecretChoice | undefined> = {},
  ): Promise<ProposalOutcome & { literalWarning?: boolean }> {
    const preset = findPreset(presetId);
    if (!preset) return { ok: false, error: { kind: "unknown", id: presetId } };
    const view = await this.load();
    const file = this.writable(view, "global");
    if (!("snapshot" in file)) return { ok: false, error: file };
    const { entry, store, literalWarning } = presetEntry(preset, choices);
    const outcome = guard(() =>
      proposeAddServers(file, [{ name: preset.name, entry }], { kind: "add-mcp-server" }, this.editContext()),
    );
    if (outcome.ok && store.length > 0) this.pendingSecrets.set(outcome.proposal.id, store);
    return { ...outcome, literalWarning };
  }

  /** Looks for other clients' MCP configuration. Reads other tools' files: only on the user's request. */
  scanImports(): McpImportCandidate[] {
    // An untrusted workspace offers nothing of its own: no `.mcp.json`, `.cursor/` or `.vscode/` file, no per-project
    // Claude Code entry, and `${workspaceFolder}` is not expanded into its path (security audit B-4).
    const folder = this.deps.isWorkspaceTrusted() ? this.deps.workspaceFolder() : undefined;
    const found = scanImportCandidates({
      homeDir: this.deps.homeDir,
      platform: this.deps.platform,
      ...(folder ? { workspaceFolder: folder } : {}),
      ...(this.deps.importEnv ?? {}),
    });
    this.candidates = new Map(found.map((candidate) => [candidate.id, candidate]));
    this.deps.logger.info(`mcp: import scan found ${found.length} file(s) with MCP servers`);
    this.changed.fire();
    return found.map(toCandidateVM);
  }

  candidate(id: string): ScannedCandidate | undefined {
    return this.candidates.get(id);
  }

  async proposeImport(request: ImportRequest): Promise<ImportOutcome> {
    const candidate = this.candidates.get(request.candidateId);
    if (!candidate)
      return { outcome: { ok: false, error: { kind: "unknown", id: request.candidateId } }, errors: [], renamed: {} };
    const view = await this.load();
    const file = this.writable(view, request.scope);
    if (!("snapshot" in file)) return { outcome: { ok: false, error: file }, errors: [], renamed: {} };

    const converted = reconvertWithUrlOverrides(candidate, request.urlOverrides ?? {});
    const wanted = new Set(request.names);
    const picked = converted.filter((server) => wanted.has(server.name) || wanted.has(server.originalName));
    const errors: McpValidationError[] = [];
    const renamed: Record<string, string> = {};
    const existing = view.servers.map((s) => ({ name: s.name, config: s.config }));
    const taken = new Set([...serverNames(file), ...this.otherNames(view, request.scope)]);
    const servers: NewServer[] = [];
    const secrets: { variable: string; value: string }[] = [...(request.secrets ?? [])];
    const contextWindow = this.deps.contextWindow?.();

    const folder = this.deps.workspaceFolder();
    for (const server of picked) {
      const config = server.config;
      if (!config) {
        errors.push(skipError(server));
        continue;
      }
      // A server that runs this workspace's files belongs to this project: in the user-level file it would run in
      // every project, from wherever this folder is (audit B-4).
      if (request.scope === "global" && folder !== undefined && mentionsFolder(config, folder, this.deps.platform)) {
        errors.push({ code: "workspace-path-global", name: server.name, detail: folder });
        continue;
      }
      const same = findEquivalentServer(config, existing);
      if (same) {
        errors.push({ code: "namespace-clash", name: server.name, detail: same });
        continue;
      }
      let name = server.name;
      for (
        let n = 2;
        taken.has(name) || [...taken].some((t) => t.replace(/-/g, "_") === name.replace(/-/g, "_"));
        n++
      ) {
        name = `${server.name}-${n}`;
      }
      if (name !== server.name) renamed[name] = server.originalName;
      taken.add(name);
      const entry = structuredClone(config) as unknown as Record<string, unknown>;
      applyValueChoices(
        entry,
        request.valueChoices?.[server.name] ?? request.valueChoices?.[server.originalName],
        secrets,
      );
      if (entry.exposure === undefined) entry.exposure = defaultExposureFor(undefined, contextWindow).exposure;
      servers.push({ name, entry: withHomeCwd(name, entry, request.scope) });
    }
    if (servers.length === 0) return { errors, renamed };
    const outcome = guard(() =>
      proposeAddServers(
        file,
        servers,
        { kind: "import-mcp-servers", otherNames: this.otherNames(view, request.scope) },
        this.editContext(),
      ),
    );
    if (outcome.ok && secrets.length > 0) this.pendingSecrets.set(outcome.proposal.id, secrets);
    return { outcome, errors, renamed };
  }

  /**
   * Forget a proposal that was not applied (drops the secrets waiting for it). Callers that drop a proposal after a
   * declined `apply`, or replace it with a recomputed one, must call this.
   */
  discard(proposal: ConfigProposal): void {
    this.pendingSecrets.delete(proposal.id);
  }

  // -------------------------------------------------------------------------------------------
  // Applying
  // -------------------------------------------------------------------------------------------

  async apply(proposal: ConfigProposal, hooks: McpApplyHooks = {}): Promise<McpApplyOutcome> {
    const fail = (reason: Extract<ApplyResult, { ok: false }>["reason"], message?: string): McpApplyOutcome => ({
      result: { ok: false, proposalId: proposal.id, reason, ...(message ? { message } : {}) },
      verifyErrors: [],
      rolledBack: false,
      recommendations: [],
    });
    if (proposal.target.scope === "project" && !this.deps.isWorkspaceTrusted()) return fail("untrusted-workspace");
    let result: ApplyResult;
    try {
      result = hooks.consented
        ? await this.deps.io.applyConsented(proposal)
        : await this.deps.io.applyWithConsent(proposal);
    } catch (error) {
      result = { ok: false, proposalId: proposal.id, reason: "write-failed", message: errorMessage(error) };
    }
    const names = proposal.summary
      .map((item) => item.params?.name)
      .filter((name): name is string => typeof name === "string");
    if (!result.ok) {
      // A declined proposal may be applied later (the settings view keeps it): its secrets wait with it. Whoever
      // drops the proposal calls `discard`.
      if (result.reason !== "declined") {
        this.deps.logger.warn(`mcp: ${proposal.kind} not written to ${proposal.target.path}: ${result.reason}`);
        this.discard(proposal);
      }
      return { result, verifyErrors: [], rolledBack: false, recommendations: [] };
    }
    this.deps.logger.info(
      `mcp: ${proposal.kind} (${[...new Set(names)].join(", ")}) written to ${proposal.target.path}` +
        (result.backupPath ? `; backup ${result.backupPath}` : ""),
    );
    await this.storePendingSecrets(proposal);
    this.changed.fire();

    if (hooks.skipVerify) {
      this.written.fire({ proposal, followUp: await this.followUpAfterWrite(proposal) });
      return { result, verifyErrors: [], rolledBack: false, recommendations: [] };
    }
    const status = await this.refreshStatus();
    const verifyErrors = errorsCausedByWrite(status, proposal.target.path, names);
    if (verifyErrors.length > 0) {
      this.deps.logger.warn(`mcp: Pi reports problems after the write: ${verifyErrors.join(" | ")}`);
      if (hooks.confirmRollback && (await hooks.confirmRollback(verifyErrors))) {
        const restored = await this.deps.io.revert(proposal).catch(() => false);
        this.deps.logger.info(`mcp: rollback of ${proposal.target.path} ${restored ? "done" : "failed"}`);
        if (restored) {
          this.statusResult = undefined;
          this.statusState = "never";
          this.changed.fire();
          // A session that started while the rejected file was on disk read it: reload with the restored file.
          this.written.fire({ proposal, followUp: await this.followUpAfterWrite(proposal), rolledBack: true });
          return {
            result: {
              ok: false,
              proposalId: proposal.id,
              reason: "validation-failed",
              message: verifyErrors.join("\n"),
            },
            status,
            verifyErrors,
            rolledBack: true,
            recommendations: [],
          };
        }
      }
    }
    this.written.fire({ proposal, followUp: await this.followUpAfterWrite(proposal) });
    const recommendations =
      proposal.kind === "add-mcp-server" || proposal.kind === "import-mcp-servers"
        ? await this.recommendations(names, status)
        : [];
    return { result, status, verifyErrors, rolledBack: false, recommendations };
  }

  private async storePendingSecrets(proposal: ConfigProposal): Promise<void> {
    const pending = this.pendingSecrets.get(proposal.id);
    this.pendingSecrets.delete(proposal.id);
    for (const { variable, value } of pending ?? []) {
      if (!isStorableVariableName(variable)) {
        this.deps.logger.error(`mcp: not storing ${variable}: Pi Atelier never sets that name in Pi's environment`);
        continue;
      }
      try {
        await this.deps.secrets.set(variable, value);
        this.deps.logger.info(`mcp: stored ${variable} in SecretStorage`);
      } catch (error) {
        this.deps.logger.error(`mcp: could not store ${variable} in SecretStorage: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Exposure to offer for servers written with `exposure: "hidden"` and no per-tool choice, now that the
   * status check knows their tools.
   */
  async recommendations(
    names: string[],
    status: McpStatusResult | undefined = this.statusResult,
  ): Promise<ExposureRecommendation[]> {
    const view = await this.load();
    const contextWindow = this.deps.contextWindow?.();
    const out: ExposureRecommendation[] = [];
    for (const name of new Set(names)) {
      const entry = view.servers.find((server) => server.name === name);
      const listed = findListServer(status, name);
      if (!entry || !listed || listed.state !== "connected") continue;
      if (entry.config.exposure !== NEW_ENTRY_EXPOSURE || entry.config.toolExposure) continue;
      out.push({
        name,
        scope: entry.scope,
        tools: listed.tools,
        recommendation: defaultExposureFor(listed.tools.length, contextWindow),
      });
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Secrets, sign-in
  // -------------------------------------------------------------------------------------------

  /**
   * Variables from SecretStorage that enabled servers refer to, for a session launch (`SessionDeps.getLaunchEnv`
   * includes these). They stay in Pi's environment: Pi resolves `${VAR}` from it when it connects. The service
   * remembers what sessions got, to tell when they need a restart.
   */
  async getLaunchEnv(): Promise<Record<string, string>> {
    const env = await this.variablesForPi();
    this.sessionEnvKey = envKey(env);
    return env;
  }

  /** The same variables for `pi mcp …` runs (does not count as a session launch). */
  private async variablesForPi(): Promise<Record<string, string>> {
    const view = await this.load();
    return buildLaunchEnv(this.deps.secrets, view.servers);
  }

  /**
   * Whether running sessions got other variables than they would get now. Only true once a session launched;
   * the new state counts as what sessions have from then on (they are about to restart).
   */
  private async sessionEnvChanged(): Promise<boolean> {
    if (this.sessionEnvKey === undefined) return false;
    const next = envKey(await this.variablesForPi().catch(() => ({})));
    if (next === this.sessionEnvKey) return false;
    this.sessionEnvKey = next;
    return true;
  }

  /** The proposal's follow-ups, plus a restart when the write changed the variables sessions need. */
  private async followUpAfterWrite(proposal: ConfigProposal): Promise<ProposalFollowUp[]> {
    const restart = await this.sessionEnvChanged();
    return restart && !proposal.followUp.includes("restart-session")
      ? [...proposal.followUp, "restart-session"]
      : [...proposal.followUp];
  }

  private async afterSecretChange(): Promise<void> {
    if (await this.sessionEnvChanged()) {
      this.deps.logger.info("mcp: the variables for MCP servers changed; restarting sessions so Pi gets them");
      this.launchEnvChanged.fire();
    }
  }

  async storeSecret(variable: string, value: string): Promise<void> {
    // Audit B-5: a name such as NODE_OPTIONS or PIA_PROJECT_TRUST would change how every Pi process runs.
    if (!isStorableVariableName(variable)) throw new Error(`${variable} cannot be stored for Pi's environment`);
    await this.deps.secrets.set(variable, value);
    this.deps.logger.info(`mcp: stored ${variable} in SecretStorage`);
    this.changed.fire();
    await this.afterSecretChange();
  }

  async deleteSecret(variable: string): Promise<void> {
    await this.deps.secrets.delete(variable);
    this.deps.logger.info(`mcp: removed ${variable} from SecretStorage`);
    this.changed.fire();
    await this.afterSecretChange();
  }

  /**
   * OAuth sign-in. Pass `sendSlashCommand` when a session is running (Pi then asks through the chat); without
   * it `pi mcp login` runs as a child process.
   */
  async signIn(
    name: string,
    options: {
      sendSlashCommand?: (command: string) => Promise<void>;
      remote: boolean;
      openExternal(url: string): Promise<unknown>;
    },
  ): Promise<McpSignInOutcome> {
    const env = await this.variablesForPi().catch(() => ({}));
    this.deps.logger.info(`mcp: sign-in to ${name} (${options.sendSlashCommand ? "session" : "pi mcp login"})`);
    const outcome = await signInMcpServer(this.deps.cli, {
      name,
      cwd: this.cwd(),
      env,
      remote: options.remote,
      openExternal: options.openExternal,
      ...(options.sendSlashCommand ? { sendSlashCommand: options.sendSlashCommand } : {}),
    });
    if (outcome.via === "cli") {
      this.deps.logger.info(`mcp: sign-in to ${name} ${outcome.ok ? "finished" : "failed"}`);
    }
    return outcome;
  }

  /** Deletes the stored OAuth credentials (`/mcp logout` in a session, else `pi mcp logout`). */
  async signOut(
    name: string,
    options: { sendSlashCommand?: (command: string) => Promise<void> } = {},
  ): Promise<{ ok: boolean; message: string }> {
    this.deps.logger.info(`mcp: sign-out from ${name}`);
    if (options.sendSlashCommand) {
      await options.sendSlashCommand(`/mcp logout ${name}`);
      return { ok: true, message: "" };
    }
    const result = await this.deps.cli.run(["mcp", "logout", name], { cwd: this.cwd(), timeoutMs: 30_000 });
    const ok = result.spawnError === undefined && !result.timedOut && result.code === 0;
    return { ok, message: (ok ? result.stdout : result.stderr || result.spawnError || "").trim() };
  }

  /** Values in a server's `env` / headers that are literals (offer to move them to SecretStorage). */
  literalValues(config: McpServerConfig): { env: string[]; headers: string[] } {
    return literalValueKeys(config);
  }
}

/** Edits throw when the text does not parse (the file changed between reading and editing): report it. */
function guard(compute: () => ProposalOutcome): ProposalOutcome {
  try {
    return compute();
  } catch (error) {
    return { ok: false, error: { kind: "parse-error", detail: errorMessage(error) } };
  }
}

function skipError(server: ImportedMcpServer): McpValidationError {
  if (server.skipped?.error) return server.skipped.error;
  if (server.skipped?.reason === "sse") return { code: "sse-unsupported", name: server.name };
  return { code: "missing-transport", name: server.name, ...(server.skipped ? { detail: server.skipped.reason } : {}) };
}

function applyValueChoices(
  entry: Record<string, unknown>,
  choices: { env?: Record<string, McpValueChoice>; headers?: Record<string, McpValueChoice> } | undefined,
  secrets: { variable: string; value: string }[],
): void {
  if (!choices) return;
  for (const field of ["env", "headers"] as const) {
    const map = entry[field];
    const fieldChoices = choices[field];
    if (!isRecord(map) || !fieldChoices) continue;
    for (const [key, choice] of Object.entries(fieldChoices)) {
      const current = map[key];
      if (typeof current !== "string") continue;
      // A reserved name is renamed (`MCP_` prefix) rather than stored; the diff shows the name written (audit B-5).
      const storable = (variable: string) =>
        isStorableVariableName(variable) ? variable : storableEnvName(toEnvName(variable));
      const resolved = resolveSecretChoice(
        choice.kind === "move-to-secret-storage"
          ? { kind: "secret-storage", variable: storable(choice.variable), value: unescapeLiteralFromPi(current) }
          : choice.kind === "secret-storage"
            ? { ...choice, variable: storable(choice.variable) }
            : choice,
      );
      map[key] = resolved.written;
      if (resolved.store) secrets.push(resolved.store);
    }
  }
}

function listDirectory(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
