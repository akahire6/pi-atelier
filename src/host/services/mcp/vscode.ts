// VS Code adapter for MCP management: SecretStorage, the consent dialog, commands and a QuickPick-based
// manager (the keyboard alternative to the settings webview's MCP tab). Logic lives in service.ts and the modules
// it uses; this file only asks questions and shows results.
//
// Commands: piAtelier.manageMcp (the settings view's MCP tab, when `openSettings` is given), piAtelier.manageMcpQuick
//           (the QuickPick manager), piAtelier.importMcpServers, piAtelier.addBraveSearchMcp,
//           piAtelier.refreshMcpStatus.

import os from "node:os";
import path from "node:path";
import { storableEnvName } from "@shared/env";
import { NS } from "@shared/identity";
import {
  BRAVE_SEARCH_MCP_PRESET,
  defaultExposureFor,
  MCP_DEFERRED_MIN_CONTEXT,
  MCP_SERVER_NAME_PATTERN,
  type McpExposure,
  type McpScope,
  type McpValidationError,
  toEnvName,
} from "@shared/mcp";
import type { ApplyResult, ConfigProposal } from "@shared/proposals";
import type { McpImportCandidate, McpServerVM, McpTab } from "@shared/protocol/settings";
import * as vscode from "vscode";
import { showErrorMessage, showInformationMessage, showWarningMessage, withProgress } from "../../notifications";
import { redactSecrets } from "../../pi/launcher";
import type { Logger } from "../../ports";
import { parsePastedServers, splitCommandLine } from "./drafts";
import type { McpProposalError, ProposalOutcome } from "./edits";
import { handleMcpIntent, type McpIntentName, type McpIntentResult } from "./intents";
import { createMcpConfigIo, createMcpPiCli, type PiCliEnvironment } from "./io";
import type { McpSecretStore } from "./ports";
import type { PiCommandInfo } from "./replacement";
import { detectReplacementFromCommands } from "./replacement";
import {
  isStorableVariableName,
  isValidVariableName,
  keychainCommand,
  type McpSecretChoice,
  resolveSecretChoice,
  suggestVariableName,
} from "./secrets";
import {
  type ExposureRecommendation,
  type McpApplyOutcome,
  McpService,
  type McpValueChoice,
  type McpWriteEvent,
} from "./service";

export const MCP_COMMANDS = {
  manage: `${NS}.manageMcp`,
  manageQuick: `${NS}.manageMcpQuick`,
  importServers: `${NS}.importMcpServers`,
  addBraveSearch: `${NS}.addBraveSearchMcp`,
  refreshStatus: `${NS}.refreshMcpStatus`,
} as const;

/** SecretStorage keys: `piAtelier.mcp.env.<VAR>`; the list of names lives in globalState (values never do). */
const SECRET_PREFIX = `${NS}.mcp.env.`;
const SECRET_INDEX_KEY = `${NS}.mcp.secretNames`;

export interface McpServicesDeps {
  logger: Logger;
  /** The shared consent adapter (src/host/services/config/consent.ts). */
  consent: {
    review(proposal: ConfigProposal): Promise<ApplyResult>;
    applyConsented(proposal: ConfigProposal): Promise<ApplyResult>;
  };
  /** `<global storage>/config-backups` (the folder the consent adapter uses). */
  backupDir: string;
  /** How to run `pi`: the located binary and the environment sessions get (login shell, `piAtelier.pi.env`). */
  resolvePiCli(): Promise<PiCliEnvironment | undefined>;
  /** Pi's agent directory as the Pi child sees it (`resolveAgentDir` with the child's environment). */
  agentDir(): string;
  /**
   * The workspace folder whose `.pi/mcp.json` and trust the MCP tab shows: in a multi-root workspace, the folder of the
   * focused chat (or of the active editor). Default: the first folder.
   */
  projectFolder?(): string | undefined;
  /** Whether Pi gets this variable from its own environment. Default: the extension host's `process.env`. */
  hasEnvironmentVariable?(name: string): boolean;
  /** Context window of the active chat model, for exposure recommendations. */
  contextWindow?(): number | undefined;
  /** Sends a slash command through a running chat session, or undefined when none runs. */
  slashCommandSender?(): ((command: string) => Promise<void>) | undefined;
  /** Opens the MCP tab of the settings view (`piAtelier.manageMcp`). Without it the command opens the QuickPick. */
  openSettings?(): void;
}

export interface McpServicesApi {
  readonly service: McpService;
  /** `SessionDeps.getLaunchEnv` contribution: SecretStorage variables that enabled MCP servers refer to. */
  getLaunchEnv(): Promise<Record<string, string>>;
  /**
   * A configuration file was written and verified with `pi mcp list` (or rolled back): sessions act on
   * `event.followUp` (reload, or restart when their variables changed). The only source of MCP follow-ups.
   */
  onDidWrite(listener: (event: McpWriteEvent) => void): vscode.Disposable;
  /** A stored variable changed that running sessions use: restart them. */
  onDidChangeLaunchEnv(listener: () => void): vscode.Disposable;
  /** The MCP tab's data changed. */
  onDidChange(listener: () => void): vscode.Disposable;
  tab(): Promise<McpTab>;
  /** Settings webview `mcp.*` intents. */
  handleIntent<K extends McpIntentName>(
    name: K,
    payload: Parameters<typeof handleMcpIntent<K>>[2],
  ): Promise<McpIntentResult<K>>;
  /** Applies an MCP proposal (verification, rollback offer, reload event). `consented`: skip the modal. */
  applyProposal(proposal: ConfigProposal, options?: { consented?: boolean }): Promise<McpApplyOutcome>;
  /** A running session's `get_commands`: tells whether an extension replaced the built-in `/mcp`. */
  reportSessionCommands(commands: PiCommandInfo[] | undefined): void;
  /** Opens the QuickPick manager. */
  manage(): Promise<void>;
}

function createSecretStore(context: vscode.ExtensionContext): McpSecretStore {
  const names = () => context.globalState.get<string[]>(SECRET_INDEX_KEY) ?? [];
  return {
    get: async (variable) => (await context.secrets.get(SECRET_PREFIX + variable)) ?? undefined,
    async set(variable, value) {
      await context.secrets.store(SECRET_PREFIX + variable, value);
      if (!names().includes(variable)) await context.globalState.update(SECRET_INDEX_KEY, [...names(), variable]);
    },
    async delete(variable) {
      await context.secrets.delete(SECRET_PREFIX + variable);
      await context.globalState.update(
        SECRET_INDEX_KEY,
        names().filter((name) => name !== variable),
      );
    },
    names,
  };
}

export function activateMcpServices(
  context: vscode.ExtensionContext,
  deps: McpServicesDeps,
): { disposables: vscode.Disposable[]; api: McpServicesApi } {
  const io = createMcpConfigIo({
    backupDir: deps.backupDir,
    review: (proposal) => deps.consent.review(proposal),
    applyConsented: (proposal) => deps.consent.applyConsented(proposal),
  });
  // `globalStorageUri` is `<User>/globalStorage/<extension id>`: VS Code's User folder is two levels up.
  const vscodeUserDir = path.dirname(path.dirname(context.globalStorageUri.fsPath));
  const service = new McpService({
    io,
    cli: createMcpPiCli(deps.resolvePiCli),
    secrets: createSecretStore(context),
    logger: deps.logger,
    agentDir: deps.agentDir,
    workspaceFolder: deps.projectFolder ?? (() => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath),
    homeDir: os.homedir(),
    platform: process.platform,
    importEnv: { vscodeUserDir, ...(process.env.APPDATA ? { appData: process.env.APPDATA } : {}) },
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    hasEnvironmentVariable: deps.hasEnvironmentVariable ?? ((name) => Boolean(process.env[name])),
    ...(deps.contextWindow ? { contextWindow: deps.contextWindow } : {}),
  });
  const ui = new McpUi(service, deps);
  const disposables: vscode.Disposable[] = [
    vscode.commands.registerCommand(MCP_COMMANDS.manage, () => (deps.openSettings ? deps.openSettings() : ui.manage())),
    vscode.commands.registerCommand(MCP_COMMANDS.manageQuick, () => ui.manage()),
    vscode.commands.registerCommand(MCP_COMMANDS.importServers, () => ui.importServers()),
    vscode.commands.registerCommand(MCP_COMMANDS.addBraveSearch, () => ui.addBraveSearch()),
    vscode.commands.registerCommand(MCP_COMMANDS.refreshStatus, () => ui.refresh()),
  ];
  const intentContext = () => {
    const send = deps.slashCommandSender?.();
    return {
      remote: vscode.env.remoteName !== undefined,
      openExternal: (url: string) => Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
      ...(send ? { sendSlashCommand: send } : {}),
    };
  };
  const api: McpServicesApi = {
    service,
    getLaunchEnv: () => service.getLaunchEnv(),
    onDidWrite: (listener) => new vscode.Disposable(service.onDidWrite(listener)),
    onDidChangeLaunchEnv: (listener) => new vscode.Disposable(service.onDidChangeLaunchEnv(listener)),
    onDidChange: (listener) => new vscode.Disposable(service.onDidChange(listener)),
    tab: () => service.tab(),
    handleIntent: (name, payload) => handleMcpIntent(service, name, payload, intentContext()),
    applyProposal: (proposal, options = {}) =>
      service.apply(proposal, {
        ...(options.consented ? { consented: true } : {}),
        confirmRollback: (errors) => ui.confirmRollback(errors),
      }),
    reportSessionCommands: (commands) =>
      service.setSessionReplacement(commands ? detectReplacementFromCommands(commands) : undefined),
    manage: () => ui.manage(),
  };
  return { disposables, api };
}

// ---------------------------------------------------------------------------------------------------------
// QuickPick manager
// ---------------------------------------------------------------------------------------------------------

type Choice<A> = vscode.QuickPickItem & { action?: A };

function separator(label: string): vscode.QuickPickItem {
  return { label, kind: vscode.QuickPickItemKind.Separator };
}

function stateIcon(server: McpServerVM): string {
  if (server.enabled === false) return "$(circle-slash)";
  switch (server.state) {
    case "connected":
      return "$(pass-filled)";
    case "needs-auth":
      return "$(key)";
    case "failed":
    case "disconnected":
    case "closed":
      return "$(error)";
    default:
      return "$(circle-outline)";
  }
}

function stateLabel(server: McpServerVM): string {
  if (server.enabled === false) return vscode.l10n.t("disabled");
  switch (server.state) {
    case undefined:
      return vscode.l10n.t("not checked");
    case "connected":
      return server.tools?.length === 1
        ? vscode.l10n.t("connected, 1 tool")
        : vscode.l10n.t("connected, {0} tools", server.tools?.length ?? 0);
    case "needs-auth":
      return vscode.l10n.t("needs sign-in");
    case "failed":
      return vscode.l10n.t("failed");
    default:
      return server.state;
  }
}

function exposureLabel(exposure: McpExposure): string {
  switch (exposure) {
    case "direct":
      return vscode.l10n.t("direct");
    case "deferred":
      return vscode.l10n.t("deferred");
    case "codemode":
      return vscode.l10n.t("codemode");
    case "hidden":
      return vscode.l10n.t("hidden");
  }
}

function exposureDetail(exposure: McpExposure): string {
  switch (exposure) {
    case "direct":
      return vscode.l10n.t(
        "Declared to the model like built-in tools. Best for small local models; every declared tool costs context on each request.",
      );
    case "deferred":
      return vscode.l10n.t(
        "Found with tool_search, then declared. Needs a two-step call; worth it from a 32k context window.",
      );
    case "codemode":
      return vscode.l10n.t(
        "Pi's default: called from JavaScript (codemode) scripts. Needs a model that writes code reliably.",
      );
    case "hidden":
      return vscode.l10n.t("Registered but unreachable. Combine with per-tool exposure to declare only a few tools.");
  }
}

function validationText(error: McpValidationError): string {
  switch (error.code) {
    case "invalid-name":
      return vscode.l10n.t('"{0}": names may contain only letters, digits, _ and -.', error.name);
    case "namespace-clash":
      return vscode.l10n.t(
        '"{0}" clashes with the existing server "{1}" (names that differ only in - and _ count as the same).',
        error.name,
        error.detail ?? "",
      );
    case "sse-unsupported":
      return vscode.l10n.t('"{0}" uses the legacy SSE transport, which Pi does not support.', error.name);
    case "missing-transport":
      return vscode.l10n.t('"{0}" needs a command or a URL.', error.name);
    case "invalid-url":
      return vscode.l10n.t('"{0}": the URL must start with http:// or https://.', error.name);
    case "auth-in-project":
      return vscode.l10n.t('"{0}": "auth" is only allowed in the user-level mcp.json.', error.name);
    case "workspace-path-global":
      return vscode.l10n.t(
        '"{0}" runs files of this workspace, so it can only be added to the project\'s .pi/mcp.json, not to every project.',
        error.name,
      );
    default:
      return vscode.l10n.t(
        '"{0}" is not valid for Pi ({1}{2}).',
        error.name,
        error.code,
        error.detail ? `: ${error.detail}` : "",
      );
  }
}

function proposalErrorText(error: McpProposalError): string {
  switch (error.kind) {
    case "validation":
      return validationText(error.error);
    case "parse-error":
      return vscode.l10n.t(
        "The file is not valid JSON, so it cannot be edited safely. Fix it first. ({0})",
        error.detail ?? "",
      );
    case "not-found":
      return vscode.l10n.t('No server named "{0}" in that file.', error.name);
    case "no-change":
      return vscode.l10n.t("Nothing to change.");
    case "read-only":
      return vscode.l10n.t(
        "{0} replaces Pi's built-in MCP support, so mcp.json does not affect sessions. Editing is turned off.",
        error.replacedBy,
      );
    case "untrusted-workspace":
      return vscode.l10n.t("Project files are not edited in Restricted Mode. Trust the workspace first.");
    case "no-workspace":
      return vscode.l10n.t("Open a folder to use project-level MCP servers.");
    case "unknown":
      return vscode.l10n.t('"{0}" is no longer available. Try again.', error.id);
  }
}

class McpUi {
  constructor(
    private readonly service: McpService,
    private readonly deps: McpServicesDeps,
  ) {}

  // -- top level ---------------------------------------------------------------------------------

  async manage(): Promise<void> {
    type Action =
      | { kind: "server"; server: McpServerVM }
      | { kind: "add" | "import" | "brave" | "refresh" | "open-user" | "open-project" | "logs" };
    for (;;) {
      const tab = await this.service.tab();
      const readOnly = tab.replacedBy !== undefined;
      const items: Choice<Action>[] = [];
      if (readOnly) {
        items.push({
          label: `$(info) ${vscode.l10n.t("Read-only: {0} replaces Pi's built-in MCP support", tab.replacedBy ?? "")}`,
          detail: vscode.l10n.t(
            "Sessions do not read mcp.json while it is installed. Remove it to manage servers here.",
          ),
        });
      }
      if (!readOnly) {
        items.push(
          { label: `$(add) ${vscode.l10n.t("Add a server…")}`, action: { kind: "add" } },
          {
            label: `$(cloud-download) ${vscode.l10n.t("Import from other apps…")}`,
            detail: vscode.l10n.t("Claude Code, Claude Desktop, Cursor, VS Code, Copilot, Cline"),
            action: { kind: "import" },
          },
        );
        if (!tab.presets.find((p) => p.id === BRAVE_SEARCH_MCP_PRESET.id)?.installed) {
          items.push({
            label: `$(search) ${vscode.l10n.t("Add Brave Search")}`,
            detail: vscode.l10n.t("Web search with two tools, declared directly"),
            action: { kind: "brave" },
          });
        }
      }
      items.push({
        label: `$(refresh) ${vscode.l10n.t("Check status")}`,
        detail: vscode.l10n.t("Runs pi mcp list: connects to every enabled server once"),
        action: { kind: "refresh" },
      });
      if (tab.status.state === "failed")
        items.push({ label: `$(warning) ${vscode.l10n.t("The last status check failed")}`, action: { kind: "logs" } });
      for (const error of tab.status.errors) items.push({ label: `$(warning) ${error}` });
      if (tab.status.note) items.push({ label: `$(info) ${tab.status.note}` });
      for (const error of tab.validationErrors) items.push({ label: `$(warning) ${validationText(error)}` });
      if (tab.userFile.parseError)
        items.push({
          label: `$(error) ${vscode.l10n.t("{0} is not valid JSON: {1}", tab.userFile.path, tab.userFile.parseError)}`,
          action: { kind: "open-user" },
        });

      items.push(separator(vscode.l10n.t("Servers")));
      if (tab.servers.length === 0) items.push({ label: vscode.l10n.t("No MCP servers configured yet.") });
      for (const server of tab.servers) {
        const exposure = server.exposure ?? "codemode";
        const description = [
          stateLabel(server),
          exposureLabel(exposure),
          server.scope === "project" ? vscode.l10n.t("project") : vscode.l10n.t("user"),
        ].join(" · ");
        const details: string[] = [server.url ?? [server.command, ...(server.args ?? [])].join(" ")];
        if (server.missingEnv.length > 0) details.push(vscode.l10n.t("missing: {0}", server.missingEnv.join(", ")));
        if (server.overriddenBy) details.push(vscode.l10n.t("adjusted by the project file"));
        if (server.error) details.push(server.error.split("\n")[0] ?? "");
        items.push({
          label: `${stateIcon(server)} ${server.name}`,
          description,
          detail: details.join(" — "),
          action: { kind: "server", server },
        });
      }
      items.push(separator(vscode.l10n.t("Files")));
      items.push({
        label: `$(go-to-file) ${vscode.l10n.t("Open the user mcp.json")}`,
        description: tab.userFile.path,
        action: { kind: "open-user" },
      });
      if (this.service.projectFilePath()) {
        items.push({
          label: `$(go-to-file) ${vscode.l10n.t("Open the project .pi/mcp.json")}`,
          description: tab.projectFile.path,
          action: { kind: "open-project" },
        });
      }

      const picked = await vscode.window.showQuickPick(items, {
        title: vscode.l10n.t("MCP servers (Pi)"),
        placeHolder: vscode.l10n.t("Pick a server to change it, or an action"),
        matchOnDescription: true,
        matchOnDetail: true,
      });
      if (!picked) return;
      const action = picked.action;
      if (!action) continue;
      switch (action.kind) {
        case "server":
          await this.serverActions(action.server, readOnly);
          break;
        case "add":
          await this.addServer();
          break;
        case "import":
          await this.importServers();
          break;
        case "brave":
          await this.addBraveSearch();
          break;
        case "refresh":
          await this.refresh();
          break;
        case "open-user":
          await this.openFile(this.service.userFilePath());
          return;
        case "open-project": {
          const file = this.service.projectFilePath();
          if (file) await this.openFile(file);
          return;
        }
        case "logs":
          await vscode.commands.executeCommand(`${NS}.showLogs`);
          return;
      }
    }
  }

  async refresh(): Promise<void> {
    const status = await withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t("Checking MCP servers (connects to each enabled server)…"),
      },
      () => this.service.refreshStatus(),
    );
    if (!status.ok) {
      const message =
        status.failure === "spawn"
          ? vscode.l10n.t("Pi was not found, so the MCP status cannot be checked.")
          : status.failure === "timeout"
            ? vscode.l10n.t("pi mcp list did not finish in time.")
            : vscode.l10n.t("pi mcp list printed something unexpected. See the log for details.");
      void showWarningMessage(message);
      return;
    }
    const failed = status.list.servers.filter((s) => s.enabled && s.state !== "connected");
    if (failed.length > 0 || status.list.errors.length > 0) {
      void showWarningMessage(
        vscode.l10n.t(
          "MCP: {0} of {1} enabled servers are not connected; {2} configuration errors.",
          failed.length,
          status.list.servers.filter((s) => s.enabled).length,
          status.list.errors.length,
        ),
      );
    }
  }

  // -- one server ----------------------------------------------------------------------------------

  private async serverActions(server: McpServerVM, readOnly: boolean): Promise<void> {
    type Action =
      | "enable"
      | "disable"
      | "enable-project"
      | "disable-project"
      | "exposure"
      | "tools"
      | "sign-in"
      | "sign-out"
      | "remove"
      | "open"
      | "error"
      | { variable: string };
    const items: Choice<Action>[] = [];
    const workspace = this.service.projectFilePath() !== undefined && vscode.workspace.isTrusted;
    if (!readOnly) {
      items.push(
        server.enabled === false
          ? { label: `$(check) ${vscode.l10n.t("Enable")}`, action: "enable" }
          : { label: `$(circle-slash) ${vscode.l10n.t("Disable")}`, action: "disable" },
      );
      if (workspace && server.scope === "global") {
        items.push(
          server.enabled === false
            ? {
                label: `$(check) ${vscode.l10n.t("Enable in this project only")}`,
                description: vscode.l10n.t("adds an override to .pi/mcp.json"),
                action: "enable-project",
              }
            : {
                label: `$(circle-slash) ${vscode.l10n.t("Disable in this project only")}`,
                description: vscode.l10n.t("adds an override to .pi/mcp.json"),
                action: "disable-project",
              },
        );
      }
      items.push({
        label: `$(symbol-interface) ${vscode.l10n.t("Change exposure…")}`,
        description: exposureLabel(server.exposure ?? "codemode"),
        action: "exposure",
      });
      if (server.tools && server.tools.length > 0) {
        const direct = server.tools.filter((tool) => tool.exposure === "direct").length;
        items.push({
          label: `$(tools) ${vscode.l10n.t("Choose the tools declared directly…")}`,
          description: vscode.l10n.t("{0} of {1}", direct, server.tools.length),
          action: "tools",
        });
      }
      for (const variable of server.missingEnv) {
        items.push({
          label: `$(lock) ${vscode.l10n.t("Provide {0}…", variable)}`,
          description: vscode.l10n.t("not set for Pi"),
          action: { variable },
        });
      }
    }
    if (server.usesOAuth || server.state === "needs-auth") {
      items.push(
        { label: `$(sign-in) ${vscode.l10n.t("Sign in")}`, action: "sign-in" },
        { label: `$(sign-out) ${vscode.l10n.t("Sign out")}`, action: "sign-out" },
      );
    }
    if (server.error) items.push({ label: `$(error) ${vscode.l10n.t("Show the error")}`, action: "error" });
    items.push({
      label: `$(go-to-file) ${vscode.l10n.t("Open {0}", path.basename(server.source))}`,
      description: server.source,
      action: "open",
    });
    if (!readOnly) items.push({ label: `$(trash) ${vscode.l10n.t("Remove")}`, action: "remove" });

    const picked = await vscode.window.showQuickPick(items, { title: server.name, placeHolder: stateLabel(server) });
    const action = picked?.action;
    if (!action) return;
    if (typeof action === "object") {
      await this.provideVariable(action.variable);
      return;
    }
    switch (action) {
      case "enable":
      case "disable":
        await this.propose(this.service.proposeSettings(server.name, server.scope, { enabled: action === "enable" }), {
          skipVerify: action === "disable",
        });
        return;
      case "enable-project":
      case "disable-project":
        await this.propose(
          this.service.proposeSettings(server.name, "project", { enabled: action === "enable-project" }),
          { skipVerify: action === "disable-project" },
        );
        return;
      case "exposure":
        await this.chooseExposure(server);
        return;
      case "tools":
        await this.chooseDirectTools(
          server.name,
          server.scope,
          server.tools?.map((tool) => tool.name) ?? [],
          server.toolExposure,
        );
        return;
      case "sign-in":
        await this.signIn(server.name);
        return;
      case "sign-out": {
        const send = this.deps.slashCommandSender?.();
        const result = await this.service.signOut(server.name, send ? { sendSlashCommand: send } : {});
        // Pi's own output goes to the log, not into the notification (audit B-2).
        if (result.message) this.deps.logger.info(`mcp: sign-out of ${server.name}: ${result.message}`);
        void showInformationMessage(vscode.l10n.t("Signed out of {0}.", server.name));
        return;
      }
      case "error":
        await showErrorMessage(vscode.l10n.t("MCP server {0}", server.name), {
          modal: true,
          detail: server.error ?? "",
        });
        return;
      case "open":
        await this.openFile(server.source);
        return;
      case "remove": {
        const remove = vscode.l10n.t("Remove");
        const answer = await showWarningMessage(
          vscode.l10n.t("Remove the MCP server {0}?", server.name),
          { modal: true },
          remove,
        );
        if (answer === remove)
          await this.propose(this.service.proposeRemove(server.name, server.scope), { skipVerify: true });
        return;
      }
    }
  }

  private async chooseExposure(server: McpServerVM): Promise<void> {
    const toolCount = server.tools?.length;
    const contextWindow = this.deps.contextWindow?.();
    const recommended = defaultExposureFor(toolCount, contextWindow);
    const current = server.exposure ?? "codemode";
    const items: Choice<McpExposure>[] = (["direct", "hidden", "deferred", "codemode"] as const).map((exposure) => {
      const notes: string[] = [];
      if (exposure === current) notes.push(vscode.l10n.t("current"));
      if (exposure === recommended.exposure) notes.push(vscode.l10n.t("recommended"));
      if (exposure === "deferred" && contextWindow !== undefined && contextWindow < MCP_DEFERRED_MIN_CONTEXT)
        notes.push(vscode.l10n.t("context window too small"));
      return {
        label: exposureLabel(exposure),
        description: notes.join(" · "),
        detail: exposureDetail(exposure),
        action: exposure,
      };
    });
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t("How {0}'s tools reach the model", server.name),
    });
    if (!picked?.action || picked.action === current) return;
    const applied = await this.propose(
      this.service.proposeSettings(server.name, server.scope, { exposure: picked.action }),
      { skipVerify: true },
    );
    if (applied && picked.action === "hidden" && server.tools && server.tools.length > 0) {
      await this.chooseDirectTools(
        server.name,
        server.scope,
        server.tools.map((tool) => tool.name),
        server.toolExposure,
      );
    }
  }

  private async chooseDirectTools(
    name: string,
    scope: McpScope,
    tools: string[],
    current: Record<string, McpExposure> | undefined,
  ): Promise<void> {
    const items = tools.map((tool) => ({ label: tool, picked: current?.[tool] === "direct" }));
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t("Tools of {0} declared directly", name),
      placeHolder: vscode.l10n.t("Tick the few tools the model should see. Each one costs context on every request."),
      canPickMany: true,
    });
    if (!picked) return;
    const next: Record<string, McpExposure> = {};
    for (const [key, exposure] of Object.entries(current ?? {})) {
      // Keep patterns and non-direct choices; exact direct entries are replaced by the selection.
      if (!(tools.includes(key) && exposure === "direct")) next[key] = exposure;
    }
    for (const item of picked) next[item.label] = "direct";
    await this.propose(this.service.proposeSettings(name, scope, { toolExposure: next }), { skipVerify: true });
  }

  // -- adding ---------------------------------------------------------------------------------------

  private async pickScope(): Promise<McpScope | undefined> {
    if (!this.service.projectFilePath() || !vscode.workspace.isTrusted) return "global";
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: vscode.l10n.t("User (all projects)"),
          description: this.service.userFilePath(),
          scope: "global" as const,
        },
        {
          label: vscode.l10n.t("This project"),
          description: this.service.projectFilePath(),
          detail: vscode.l10n.t(
            "Pi reads it only after you trust the project in Pi. Keep servers with credentials in the user file.",
          ),
          scope: "project" as const,
        },
      ],
      { title: vscode.l10n.t("Where should the server be configured?") },
    );
    return picked?.scope;
  }

  private async askName(taken: string[], value = ""): Promise<string | undefined> {
    return vscode.window.showInputBox({
      title: vscode.l10n.t("Server name"),
      value,
      prompt: vscode.l10n.t("Letters, digits, _ and -. Tools are named mcp__<name>__<tool>."),
      validateInput: (input) => {
        if (!MCP_SERVER_NAME_PATTERN.test(input)) return vscode.l10n.t("Use only letters, digits, _ and -.");
        if (taken.some((name) => name.replace(/-/g, "_") === input.replace(/-/g, "_")))
          return vscode.l10n.t("A server with this name already exists.");
        return undefined;
      },
    });
  }

  private async addServer(): Promise<void> {
    type Kind = "brave" | "import" | "stdio" | "http" | "json";
    const picked = await vscode.window.showQuickPick<Choice<Kind>>(
      [
        {
          label: `$(search) ${vscode.l10n.t("Brave Search")}`,
          detail: vscode.l10n.t("Preset: web search with two tools"),
          action: "brave",
        },
        { label: `$(cloud-download) ${vscode.l10n.t("Import from other apps…")}`, action: "import" },
        {
          label: `$(terminal) ${vscode.l10n.t("A command (stdio)")}`,
          detail: vscode.l10n.t("For example: npx -y @modelcontextprotocol/server-filesystem ."),
          action: "stdio",
        },
        {
          label: `$(globe) ${vscode.l10n.t("A URL (streamable HTTP)")}`,
          detail: vscode.l10n.t("Remote servers; OAuth sign-in when the server asks for it"),
          action: "http",
        },
        {
          label: `$(json) ${vscode.l10n.t("Paste JSON")}`,
          detail: vscode.l10n.t("An mcpServers entry as other MCP clients document it"),
          action: "json",
        },
      ],
      { title: vscode.l10n.t("Add an MCP server") },
    );
    switch (picked?.action) {
      case "brave":
        return this.addBraveSearch();
      case "import":
        return this.importServers();
      case "stdio":
      case "http":
        return this.addManual(picked.action);
      case "json":
        return this.addFromJson();
      default:
        return;
    }
  }

  private async addManual(transport: "stdio" | "http"): Promise<void> {
    const scope = await this.pickScope();
    if (!scope) return;
    const tab = await this.service.tab();
    const name = await this.askName(tab.servers.map((s) => s.name));
    if (!name) return;
    const secrets: { variable: string; value: string }[] = [];
    if (transport === "stdio") {
      const line = await vscode.window.showInputBox({
        title: vscode.l10n.t("Command"),
        prompt: vscode.l10n.t("The program and its arguments. Pi starts it without a shell."),
        placeHolder: "npx -y @modelcontextprotocol/server-filesystem .",
        validateInput: (input) => {
          const words = splitCommandLine(input);
          if (!words) return vscode.l10n.t("A quote is not closed.");
          return words.length === 0 ? vscode.l10n.t("Enter a command.") : undefined;
        },
      });
      const words = line === undefined ? undefined : splitCommandLine(line);
      if (!words || words.length === 0) return;
      const env: Record<string, string> = {};
      for (;;) {
        const more = await vscode.window.showQuickPick(
          [
            { label: vscode.l10n.t("Done"), more: false },
            {
              label: `$(add) ${vscode.l10n.t("Add an environment variable…")}`,
              description: Object.keys(env).join(", "),
              more: true,
            },
          ],
          { title: vscode.l10n.t("Environment of {0}", name) },
        );
        if (!more) return;
        if (!more.more) break;
        const key = await vscode.window.showInputBox({
          title: vscode.l10n.t("Variable name"),
          validateInput: (input) =>
            isValidVariableName(input) ? undefined : vscode.l10n.t("Not a valid variable name."),
        });
        if (!key) continue;
        const choice = await this.askSecret(key, storableEnvName(toEnvName(key)));
        if (!choice) continue;
        const resolved = resolveSecretChoice(choice);
        env[key] = resolved.written;
        if (resolved.store) secrets.push(resolved.store);
      }
      const [command, ...args] = words as [string, ...string[]];
      await this.proposeDraft({ name, scope, transport, command, args, env }, secrets);
      return;
    }
    const url = await vscode.window.showInputBox({
      title: vscode.l10n.t("Server URL"),
      placeHolder: "https://example.com/mcp",
      validateInput: (input) =>
        /^https?:\/\/\S+$/.test(input) ? undefined : vscode.l10n.t("Enter an http:// or https:// URL."),
    });
    if (!url) return;
    const auth = await vscode.window.showQuickPick(
      [
        {
          label: vscode.l10n.t("No credentials in the file"),
          detail: vscode.l10n.t("Pi signs in with OAuth when the server asks for it"),
          auth: "none" as const,
        },
        {
          label: vscode.l10n.t("Bearer token"),
          detail: vscode.l10n.t("Sends Authorization: Bearer <token>"),
          auth: "bearer" as const,
        },
      ],
      { title: vscode.l10n.t("Authentication") },
    );
    if (!auth) return;
    const headers: Record<string, string> = {};
    if (auth.auth === "bearer") {
      const choice = await this.askSecret(vscode.l10n.t("the token"), toEnvName(`${name}_token`));
      if (!choice) return;
      const resolved = resolveSecretChoice(choice, { bearer: true });
      headers.Authorization = resolved.written;
      if (resolved.store) secrets.push(resolved.store);
    }
    await this.proposeDraft({ name, scope, transport, url, headers }, secrets);
  }

  private async proposeDraft(
    draft: Parameters<McpService["proposeAdd"]>[0],
    secrets: { variable: string; value: string }[],
  ): Promise<void> {
    const outcome = await this.service.proposeAdd(draft);
    await this.propose(Promise.resolve(outcome), { secrets });
  }

  private async addFromJson(): Promise<void> {
    const scope = await this.pickScope();
    if (!scope) return;
    const text = await vscode.window.showInputBox({
      title: vscode.l10n.t("Paste the server JSON"),
      prompt: vscode.l10n.t("One entry with its name, or a whole mcpServers object, as other MCP clients document it."),
      placeHolder: '{ "name": { "command": "npx", "args": ["-y", "…"] } }',
      ignoreFocusOut: true,
    });
    if (!text) return;
    const parsed = parsePastedServers(text);
    if (!parsed.ok) {
      void showErrorMessage(
        parsed.reason === "invalid-name"
          ? vscode.l10n.t('"{0}": names may contain only letters, digits, _ and -.', parsed.detail ?? "")
          : vscode.l10n.t("That is not an MCP server entry."),
      );
      return;
    }
    let servers = "servers" in parsed ? parsed.servers : [];
    if ("entry" in parsed) {
      const tab = await this.service.tab();
      const name = await this.askName(tab.servers.map((s) => s.name));
      if (!name) return;
      servers = [{ name, entry: parsed.entry }];
    }
    await this.propose(this.service.proposeAddEntries(servers, scope));
  }

  // -- secrets ----------------------------------------------------------------------------------------

  /** Asks how Pi should get a secret value: Keychain command, SecretStorage, a command, a variable or a literal. */
  private async askSecret(what: string, suggestedVariable: string): Promise<McpSecretChoice | undefined> {
    type Kind = McpSecretChoice["kind"] | "keychain";
    const items: Choice<Kind>[] = [];
    if (process.platform === "darwin") {
      items.push({
        label: `$(key) ${vscode.l10n.t("Read it from the macOS Keychain (recommended)")}`,
        detail: vscode.l10n.t(
          "Pi runs security find-generic-password when it connects. Nothing secret is in the file or in Pi's environment.",
        ),
        action: "keychain",
      });
    }
    items.push(
      {
        label: `$(lock) ${vscode.l10n.t("Store it in VS Code's secret storage")}`,
        detail: vscode.l10n.t(
          "Pi Atelier passes it to Pi as an environment variable (Pi reads it from there when it connects), so every command the agent runs can read it. Prefer a keychain for sensitive keys; in a terminal, export it yourself.",
        ),
        action: "secret-storage",
      },
      {
        label: `$(terminal) ${vscode.l10n.t("Run a command that prints it")}`,
        detail: vscode.l10n.t("For example: op read op://vault/item/token"),
        action: "command",
      },
      {
        label: `$(symbol-variable) ${vscode.l10n.t("Use an environment variable I set myself")}`,
        action: "env-reference",
      },
      {
        label: `$(warning) ${vscode.l10n.t("Write it into the file (not recommended)")}`,
        detail: vscode.l10n.t("Anyone who can read mcp.json can read it."),
        action: "literal",
      },
    );
    const picked = await vscode.window.showQuickPick(items, { title: vscode.l10n.t("How should Pi get {0}?", what) });
    const askVariable = () =>
      vscode.window.showInputBox({
        title: vscode.l10n.t("Variable name"),
        value: suggestedVariable,
        validateInput: (input) =>
          isStorableVariableName(input)
            ? undefined
            : isValidVariableName(input)
              ? vscode.l10n.t("Pi Atelier never sets {0} in Pi's environment. Choose another name.", input)
              : vscode.l10n.t("Not a valid variable name."),
      });
    switch (picked?.action) {
      case "keychain": {
        const service = await vscode.window.showInputBox({
          title: vscode.l10n.t("Keychain item name"),
          value: `pi-atelier.${suggestedVariable}`,
          validateInput: (input) =>
            /^[A-Za-z0-9_.@:/-]+$/.test(input) ? undefined : vscode.l10n.t("Use letters, digits and . _ - @ : / only."),
        });
        if (!service) return undefined;
        const addCommand = `security add-generic-password -U -a "$USER" -s ${service} -w`;
        const openTerminal = vscode.l10n.t("Add it in a terminal");
        const answer = await showInformationMessage(
          vscode.l10n.t("Add the secret to your Keychain once with: {0}", addCommand),
          { modal: true, detail: vscode.l10n.t("The command asks for the value without echoing it.") },
          openTerminal,
          vscode.l10n.t("Already added"),
        );
        if (answer === undefined) return undefined;
        if (answer === openTerminal) {
          const terminal = vscode.window.createTerminal({ name: vscode.l10n.t("Keychain") });
          terminal.show();
          terminal.sendText(addCommand, true);
        }
        return { kind: "command", command: keychainCommand(service) };
      }
      case "secret-storage": {
        const variable = await askVariable();
        if (!variable) return undefined;
        const value = await vscode.window.showInputBox({
          title: vscode.l10n.t("Value of {0}", variable),
          password: true,
          ignoreFocusOut: true,
        });
        return value ? { kind: "secret-storage", variable, value } : undefined;
      }
      case "command": {
        const command = await vscode.window.showInputBox({
          title: vscode.l10n.t("Command"),
          prompt: vscode.l10n.t("Runs in a shell when Pi connects; its output is used."),
        });
        return command ? { kind: "command", command } : undefined;
      }
      case "env-reference": {
        const variable = await askVariable();
        return variable ? { kind: "env-reference", variable } : undefined;
      }
      case "literal": {
        const value = await vscode.window.showInputBox({
          title: vscode.l10n.t("Value"),
          password: true,
          ignoreFocusOut: true,
        });
        return value ? { kind: "literal", value } : undefined;
      }
      default:
        return undefined;
    }
  }

  /** A variable a server refers to is missing: store it in SecretStorage. */
  private async provideVariable(variable: string): Promise<void> {
    if (!isStorableVariableName(variable)) {
      void showWarningMessage(
        vscode.l10n.t(
          "Pi Atelier never sets {0} in Pi's environment: it changes how Pi or the tools it runs behave. Change the server to use another variable.",
          variable,
        ),
      );
      return;
    }
    const value = await vscode.window.showInputBox({
      title: vscode.l10n.t("Value of {0}", variable),
      prompt: vscode.l10n.t(
        "Stored in VS Code's secret storage and passed to Pi in its environment when a session starts: every command the agent runs can read it. For a sensitive key, use a command reference that reads your OS keychain instead.",
      ),
      password: true,
      ignoreFocusOut: true,
    });
    if (!value) return;
    await this.service.storeSecret(variable, value);
    void showInformationMessage(vscode.l10n.t("{0} is stored. Chats that use it restart to get it.", variable));
  }

  // -- presets and import ------------------------------------------------------------------------------

  async addBraveSearch(): Promise<void> {
    const tab = await this.service.tab();
    if (tab.replacedBy) {
      void showWarningMessage(proposalErrorText({ kind: "read-only", replacedBy: tab.replacedBy }));
      return;
    }
    const preset = BRAVE_SEARCH_MCP_PRESET;
    if (tab.presets.find((p) => p.id === preset.id)?.installed) {
      void showInformationMessage(vscode.l10n.t("Brave Search is already configured."));
      return;
    }
    const choices: Record<string, McpSecretChoice | undefined> = {};
    for (const variable of preset.requiredEnv) {
      // Already provided (environment or secret storage): keep the preset's `${VAR}` reference.
      if (this.service.hasVariable(variable)) continue;
      const choice = await this.askSecret(vscode.l10n.t("the Brave Search API key"), variable);
      if (!choice) return;
      choices[variable] = choice;
    }
    await this.propose(this.service.proposePreset(preset.id, choices));
  }

  async importServers(): Promise<void> {
    const tab = await this.service.tab();
    if (tab.replacedBy) {
      void showWarningMessage(proposalErrorText({ kind: "read-only", replacedBy: tab.replacedBy }));
      return;
    }
    // This QuickPick runs in the host: it may use the unredacted entries (literal values, suggested URLs), which the
    // settings webview never gets.
    const candidates = this.service.scanImports().map((vm): McpImportCandidate => this.service.candidate(vm.id) ?? vm);
    if (candidates.length === 0) {
      void showInformationMessage(
        vscode.l10n.t("No MCP servers found in Claude Code, Claude Desktop, Cursor, VS Code, Copilot or Cline."),
      );
      return;
    }
    const configured = tab.servers.map((s) => s.name);
    type Item = vscode.QuickPickItem & { candidate?: McpImportCandidate; name?: string; url?: string };
    const items: Item[] = [];
    for (const candidate of candidates) {
      items.push(separator(`${sourceLabel(candidate.source)} — ${candidate.path}`));
      for (const server of candidate.servers) {
        const notes = server.warnings.map((w) => (w.detail ? `${w.code} (${w.detail})` : w.code));
        if (server.skipped && !(server.skipped.reason === "sse" && server.skipped.suggestedUrl)) {
          items.push({
            label: `$(circle-slash) ${server.originalName}`,
            description: skipLabel(server.skipped.reason),
            detail: notes.join(", "),
          });
          continue;
        }
        const url = server.skipped?.suggestedUrl;
        items.push({
          label: server.name,
          description: [
            server.origin === "project" ? vscode.l10n.t("project entry") : "",
            configured.includes(server.name) ? vscode.l10n.t("name already in use: will be renamed") : "",
            url ? vscode.l10n.t("SSE: will use {0}", url) : "",
          ]
            .filter(Boolean)
            .join(" · "),
          detail: notes.join(", "),
          candidate,
          name: server.originalName,
          ...(url ? { url } : {}),
        });
      }
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t("Import MCP servers"),
      placeHolder: vscode.l10n.t(
        "Tick the servers to copy into Pi's configuration. Nothing is changed in the other apps.",
      ),
      canPickMany: true,
      matchOnDescription: true,
    });
    const chosen = (picked ?? []).filter(
      (item): item is Item & { candidate: McpImportCandidate; name: string } => !!item.candidate && !!item.name,
    );
    if (chosen.length === 0) return;
    const scope = await this.pickScope();
    if (!scope) return;

    // One proposal per source file.
    const byCandidate = new Map<string, typeof chosen>();
    for (const item of chosen)
      byCandidate.set(item.candidate.id, [...(byCandidate.get(item.candidate.id) ?? []), item]);
    for (const [candidateId, group] of byCandidate) {
      const candidate = group[0]?.candidate;
      if (!candidate) continue;
      const valueChoices: Record<
        string,
        { env?: Record<string, McpValueChoice>; headers?: Record<string, McpValueChoice> }
      > = {};
      const secrets: { variable: string; value: string }[] = [];
      const usedVariables = new Set<string>();
      for (const item of group) {
        const server = candidate.servers.find((s) => s.originalName === item.name);
        if (!server?.config) continue;
        const literals = this.service.literalValues(server.config);
        const count = literals.env.length + literals.headers.length;
        if (count > 0) {
          const move = vscode.l10n.t("Move to secret storage");
          const answer = await vscode.window.showQuickPick(
            [
              {
                label: move,
                detail: vscode.l10n.t(
                  "The file refers to environment variables; Pi Atelier passes the values to Pi in its environment, where every command the agent runs can read them.",
                ),
              },
              {
                label: vscode.l10n.t("Keep them in mcp.json"),
                detail: vscode.l10n.t("Anyone who can read mcp.json can read them."),
              },
            ],
            {
              title:
                count === 1
                  ? vscode.l10n.t(
                      "{0} has 1 value written in plain text ({1})",
                      server.name,
                      [...literals.env, ...literals.headers].join(", "),
                    )
                  : vscode.l10n.t(
                      "{0} has {1} values written in plain text ({2})",
                      server.name,
                      count,
                      [...literals.env, ...literals.headers].join(", "),
                    ),
            },
          );
          if (!answer) return;
          if (answer.label === move) {
            const choice: { env?: Record<string, McpValueChoice>; headers?: Record<string, McpValueChoice> } = {};
            for (const field of ["env", "headers"] as const) {
              for (const key of literals[field]) {
                // Never the imported key alone: the file chooses it (NODE_OPTIONS, PIA_PROJECT_TRUST, audit B-5).
                const variable = suggestVariableName(
                  server.name,
                  key,
                  (name) => usedVariables.has(name) || this.service.hasVariable(name),
                );
                usedVariables.add(variable);
                choice[field] = { ...(choice[field] ?? {}), [key]: { kind: "move-to-secret-storage", variable } };
              }
            }
            valueChoices[server.name] = choice;
          }
        }
        for (const required of server.requiredEnv) {
          if (this.service.hasVariable(required.name)) continue;
          const value = await vscode.window.showInputBox({
            title: vscode.l10n.t("Value of {0}", required.name),
            prompt:
              required.description ??
              vscode.l10n.t(
                '{0} asked for this in VS Code (input "{1}"). Leave empty to provide it yourself.',
                server.name,
                required.from,
              ),
            password: required.secret === true,
            ignoreFocusOut: true,
          });
          if (value) secrets.push({ variable: required.name, value });
        }
      }
      const urlOverrides: Record<string, string> = {};
      for (const item of group) if (item.url) urlOverrides[item.name] = item.url;
      const result = await this.service.proposeImport({
        candidateId,
        names: group.map((item) => item.name),
        scope,
        urlOverrides,
        valueChoices,
        secrets,
      });
      if (result.errors.length > 0) {
        void showWarningMessage(
          vscode.l10n.t(
            "Not imported: {0}",
            result.errors
              .map((e) =>
                e.code === "namespace-clash" && e.detail
                  ? vscode.l10n.t("{0} (already configured as {1})", e.name, e.detail)
                  : validationText(e),
              )
              .join("; "),
          ),
        );
      }
      if (result.outcome) await this.propose(Promise.resolve(result.outcome));
    }
  }

  // -- sign-in ------------------------------------------------------------------------------------------

  private async signIn(name: string): Promise<void> {
    const send = this.deps.slashCommandSender?.();
    const outcome = await withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: send
          ? vscode.l10n.t("Signing in to {0} in the chat…", name)
          : vscode.l10n.t("Signing in to {0}: finish in the browser (up to 5 minutes)…", name),
      },
      () =>
        this.service.signIn(name, {
          remote: vscode.env.remoteName !== undefined,
          openExternal: (url) => Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
          ...(send ? { sendSlashCommand: send } : {}),
        }),
    );
    if (outcome.via === "session") return;
    if (outcome.ok) {
      void showInformationMessage(
        outcome.alreadySignedIn
          ? vscode.l10n.t("Already signed in to {0}.", name)
          : vscode.l10n.t("Signed in to {0}.", name),
      );
      void this.service.refreshStatus();
    } else {
      void showErrorMessage(vscode.l10n.t("Sign-in to {0} failed. The Pi Atelier log has the details.", name));
      this.deps.logger.warn(`mcp: sign-in output: ${redactSecrets(outcome.message)}`);
    }
  }

  // -- applying -------------------------------------------------------------------------------------------

  async confirmRollback(errors: string[]): Promise<boolean> {
    const undo = vscode.l10n.t("Undo the change");
    const answer = await showWarningMessage(
      vscode.l10n.t("Pi reports problems with the file just written."),
      { modal: true, detail: errors.join("\n") },
      undo,
      vscode.l10n.t("Keep it"),
    );
    return answer === undo;
  }

  /**
   * Shows a proposal for consent, applies it, reports the outcome and offers the exposure for new servers.
   * Resolves true when the file was written.
   */
  private async propose(
    pending: Promise<ProposalOutcome>,
    options: { skipVerify?: boolean; secrets?: { variable: string; value: string }[] } = {},
  ): Promise<boolean> {
    const outcome = await pending;
    if (!outcome.ok) {
      if (outcome.error.kind === "no-change") return false;
      void showErrorMessage(proposalErrorText(outcome.error));
      return false;
    }
    const applied = await withProgress(
      { location: vscode.ProgressLocation.Window, title: vscode.l10n.t("MCP: applying…") },
      () =>
        this.service.apply(outcome.proposal, {
          ...(options.skipVerify ? { skipVerify: true } : {}),
          confirmRollback: (errors) => this.confirmRollback(errors),
        }),
    );
    if (!applied.result.ok) {
      // The QuickPick does not keep a declined proposal: drop the secrets that waited for it.
      this.service.discard(outcome.proposal);
      if (applied.rolledBack) void showInformationMessage(vscode.l10n.t("The change was undone."));
      else if (applied.result.reason === "stale")
        void showWarningMessage(
          vscode.l10n.t("The file changed on disk in the meantime. Nothing was written; try again."),
        );
      else if (applied.result.reason !== "declined")
        void showErrorMessage(
          vscode.l10n.t("Could not write the file: {0}", applied.result.message ?? applied.result.reason),
        );
      return false;
    }
    for (const { variable, value } of options.secrets ?? []) await this.service.storeSecret(variable, value);
    await this.reportAdded(outcome.proposal, applied);
    for (const recommendation of applied.recommendations) await this.offerExposure(recommendation);
    return true;
  }

  private async reportAdded(proposal: ConfigProposal, applied: McpApplyOutcome): Promise<void> {
    if (!applied.status?.ok) return;
    const added = proposal.summary
      .filter((item) => item.code === "mcp-server-added")
      .map((item) => String(item.params?.name ?? ""));
    for (const name of added) {
      const listed = applied.status.list.servers.find((server) => server.name === name);
      if (!listed) continue;
      if (listed.state === "connected") continue;
      if (listed.state === "needs-auth") {
        const signIn = vscode.l10n.t("Sign in");
        const answer = await showInformationMessage(vscode.l10n.t("{0} needs a sign-in.", name), signIn);
        if (answer === signIn) await this.signIn(name);
      } else if (listed.enabled) {
        this.deps.logger.warn(`mcp: ${name} did not connect: ${listed.error ?? listed.state}`);
        void showWarningMessage(
          vscode.l10n.t("{0} was added but did not connect. The Pi Atelier log has the details.", name),
        );
      }
    }
  }

  /** After the first status check of a new server: offer the exposure that suits a local model (§6.8). */
  private async offerExposure(recommendation: ExposureRecommendation): Promise<void> {
    const { name, scope, tools } = recommendation;
    if (!recommendation.recommendation.pickTools) {
      const direct = vscode.l10n.t("Declare them directly (recommended)");
      const answer = await showInformationMessage(
        tools.length === 1
          ? vscode.l10n.t(
              "{0} has 1 tool: {1}. It is hidden from the model until you choose how its tools are offered.",
              name,
              tools.join(", "),
            )
          : vscode.l10n.t(
              "{0} has {1} tools: {2}. It is hidden from the model until you choose how its tools are offered.",
              name,
              tools.length,
              tools.join(", "),
            ),
        direct,
        vscode.l10n.t("Choose…"),
      );
      if (answer === direct)
        await this.propose(this.service.proposeSettings(name, scope, { exposure: "direct" }), { skipVerify: true });
      else if (answer !== undefined) {
        const tab = await this.service.tab();
        const server = tab.servers.find((s) => s.name === name);
        if (server) await this.chooseExposure(server);
      }
      return;
    }
    const pick = vscode.l10n.t("Choose tools");
    const answer = await showInformationMessage(
      vscode.l10n.t(
        "{0} has {1} tools. Small local models do best with a few directly declared tools: pick the ones you need.",
        name,
        tools.length,
      ),
      pick,
    );
    if (answer === pick) await this.chooseDirectTools(name, scope, tools, undefined);
  }

  private async openFile(file: string): Promise<void> {
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(file));
    } catch {
      void showWarningMessage(vscode.l10n.t("{0} does not exist yet.", file));
    }
  }
}

function sourceLabel(source: McpImportCandidate["source"]): string {
  switch (source) {
    case "claude-code":
      return "Claude Code";
    case "claude-desktop":
      return "Claude Desktop";
    case "cursor":
      return "Cursor";
    case "vscode":
      return "VS Code";
    case "cline":
      return "Cline";
    case "copilot":
      return "Copilot";
  }
}

function skipLabel(reason: "sse" | "unsupported-transport" | "invalid"): string {
  switch (reason) {
    case "sse":
      return vscode.l10n.t("SSE is not supported by Pi");
    case "unsupported-transport":
      return vscode.l10n.t("transport not supported by Pi");
    case "invalid":
      return vscode.l10n.t("not valid for Pi");
  }
}
