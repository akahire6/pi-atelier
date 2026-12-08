// The settings webview panel (docs/design/webview.md §6.3): one editor tab, restored after a window reload by a
// serializer, rendered with the same HTML builder and CSP as the chat (./webviewContent, ./html).
//
//   SettingsLink           pure: connects one webview to the SettingsController (ready → snapshot, patches in
//                          revision order, intent → reply, reveal a tab). Runs under Vitest with a fake port.
//   SettingsPanel          the singleton WebviewPanel and its serializer. `open(tab?)` is what
//                          HostActions.openSettings calls.
//   activateSettingsPanel  builds the controller's ports from the services and VS Code, wires change events, and
//                          registers the panel. The only function extension.ts calls.

import os from "node:os";
import path from "node:path";
import { NS } from "@shared/identity";
import { hasUnsafeKey } from "@shared/objectKeys";
import type { SettingsTab as ChatSettingsTab } from "@shared/protocol/intents";
import {
  SETTINGS_SCHEMA,
  type SettingsHostMsg,
  type SettingsIntentName,
  type SettingsSnapshot,
  type SettingsTab,
  type WorkspaceInfo,
} from "@shared/protocol/settings";
import * as vscode from "vscode";
import { showWarningMessage } from "../notifications";
import type { KeyValueStore, Logger, PiLauncher } from "../ports";
import { readProjectTrust } from "../services/mcp/trust";
import type { McpServicesApi } from "../services/mcp/vscode";
import type { ModelServicesApi } from "../services/models/vscode";
import {
  type CheckpointsPort,
  type DestructiveAction,
  type SettingsConfigPort,
  SettingsController,
  type SettingsResult,
  type SettingsSection,
} from "../services/settingsController";
import type { WebServices } from "../services/web";
import { hostProtectedGlobs } from "../session/approvals";
import type { DisposableLike, UiState } from "./link";
import { renderWebview, type WebviewEnvironment, webviewOptions } from "./webviewContent";

export const SETTINGS_PANEL_VIEW_TYPE = `${NS}.settingsPanel`;

const TABS: readonly SettingsTab[] = ["models", "mcp", "web", "permissions", "advanced"];

/** Every settings intent, for validating what the webview posts (the record type keeps it complete). */
const INTENT_NAMES: Record<SettingsIntentName, true> = {
  "models.detect": true,
  "models.addEndpoint": true,
  "models.removeEndpoint": true,
  "models.setEndpointKey": true,
  "models.clearEndpointKey": true,
  "models.proposeAdd": true,
  "models.proposeEdit": true,
  "models.proposeRemove": true,
  "models.proposeDefault": true,
  "models.checkHealth": true,
  "models.deepCheck": true,
  "models.proposeCompat": true,
  "models.proposeTuning": true,
  "mcp.refresh": true,
  "mcp.proposeAdd": true,
  "mcp.proposeUpdate": true,
  "mcp.proposeRemove": true,
  "mcp.proposeHomeCwd": true,
  "mcp.proposeExposure": true,
  "mcp.scanImports": true,
  "mcp.proposeImport": true,
  "mcp.proposePreset": true,
  "mcp.login": true,
  "mcp.logout": true,
  "mcp.setSecret": true,
  "proposal.apply": true,
  "proposal.discard": true,
  "proposal.discardAll": true,
  "proposal.openDiff": true,
  "web.update": true,
  "web.setKey": true,
  "web.clearKey": true,
  "web.test": true,
  "permissions.setDefaultMode": true,
  "permissions.removeRule": true,
  "permissions.setProtectedPaths": true,
  "permissions.update": true,
  "advanced.update": true,
  "advanced.clearCheckpoints": true,
  "file.open": true,
  "logs.show": true,
  "tab.select": true,
  "settings.openVsCode": true,
};

export function isSettingsIntentName(value: unknown): value is SettingsIntentName {
  return typeof value === "string" && Object.hasOwn(INTENT_NAMES, value);
}

/** The chat's tab names (`open.settings`) differ in one place: `webSearch` is `web` here. */
export function toSettingsTab(tab: unknown): SettingsTab | undefined {
  if (tab === "webSearch") return "web";
  return typeof tab === "string" && (TABS as readonly string[]).includes(tab) ? (tab as SettingsTab) : undefined;
}

export type ParsedSettingsMsg =
  | { kind: "ready"; schema: unknown }
  | { kind: "intent"; reqId: string; name: SettingsIntentName; payload: Record<string, unknown> }
  | { kind: "invalid"; reqId?: string; reason: string };

/** Validates a message from the webview. */
export function parseSettingsWebMsg(value: unknown): ParsedSettingsMsg {
  if (value === null || typeof value !== "object") return { kind: "invalid", reason: "not an object" };
  const msg = value as Record<string, unknown>;
  const reqId =
    typeof msg.reqId === "string" && msg.reqId.length > 0 && msg.reqId.length <= 128 ? msg.reqId : undefined;
  if (msg.type === "ready") return { kind: "ready", schema: msg.schema };
  if (msg.type !== "intent") return { kind: "invalid", ...(reqId ? { reqId } : {}), reason: "unknown message type" };
  if (!reqId) return { kind: "invalid", reason: "intent without reqId" };
  if (!isSettingsIntentName(msg.name)) return { kind: "invalid", reqId, reason: "unknown intent" };
  const payload = msg.payload ?? {};
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { kind: "invalid", reqId, reason: "payload is not an object" };
  }
  // No settings intent ever needs these keys; they reach Object.prototype in the host (security audit B-6).
  if (hasUnsafeKey(payload)) return { kind: "invalid", reqId, reason: "payload uses a reserved key" };
  return { kind: "intent", reqId, name: msg.name, payload: payload as Record<string, unknown> };
}

// ---------------------------------------------------------------------------------------------------------
// SettingsLink (pure)
// ---------------------------------------------------------------------------------------------------------

/** The parts of a webview panel the link needs. */
export interface SettingsPort {
  postMessage(message: SettingsHostMsg): PromiseLike<boolean> | boolean | undefined;
  onDidReceiveMessage(listener: (message: unknown) => void): DisposableLike;
  readonly visible: boolean;
  onDidChangeVisibility(listener: (visible: boolean) => void): DisposableLike;
}

/** What the link needs from the controller. */
export interface SettingsBackend {
  snapshot(): Promise<SettingsSnapshot>;
  handle(name: SettingsIntentName, payload: unknown): Promise<SettingsResult<SettingsIntentName>>;
  onDidChange(listener: (message: Extract<SettingsHostMsg, { type: "patch" }>) => void): () => void;
}

export interface SettingsLinkOptions {
  port: SettingsPort;
  backend: SettingsBackend;
  logger: Logger;
  /** Tab to show once the webview is ready. */
  initialTab?: SettingsTab;
}

type PatchMsg = Extract<SettingsHostMsg, { type: "patch" }>;

/**
 * Protocol: `ready` (also sent again by a webview that saw a revision gap) is answered with a full snapshot; patches
 * follow in revision order. While the panel is hidden, patches are dropped and a fresh snapshot is sent when it is
 * shown again. Patches produced while a snapshot is being built are sent after it (those it already contains are
 * dropped). Every intent gets exactly one reply.
 */
export class SettingsLink {
  private readonly options: SettingsLinkOptions;
  private readonly subscriptions: DisposableLike[];
  private readonly offPatch: () => void;
  private ready = false;
  private visible: boolean;
  private needsSnapshot = false;
  private snapshotting = false;
  private buffered: PatchMsg[] = [];
  private pendingTab: SettingsTab | undefined;
  private disposed = false;

  constructor(options: SettingsLinkOptions) {
    this.options = options;
    this.visible = options.port.visible;
    this.pendingTab = options.initialTab;
    this.subscriptions = [
      options.port.onDidReceiveMessage((message) => void this.receive(message)),
      options.port.onDidChangeVisibility((visible) => this.changeVisibility(visible)),
    ];
    this.offPatch = options.backend.onDidChange((message) => this.patch(message));
  }

  /** Shows a tab (now if the webview is ready, else right after its first snapshot). */
  reveal(tab: SettingsTab): void {
    if (this.ready && !this.snapshotting && !this.needsSnapshot) this.post({ type: "reveal", tab });
    else this.pendingTab = tab;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offPatch();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.buffered = [];
  }

  private post(message: SettingsHostMsg): void {
    if (this.disposed) return;
    try {
      void Promise.resolve(this.options.port.postMessage(message)).then(undefined, (error: unknown) =>
        this.options.logger.warn(`[settings] posting to the webview failed: ${String(error)}`),
      );
    } catch (error) {
      this.options.logger.warn(`[settings] posting to the webview failed: ${String(error)}`);
    }
  }

  private async receive(raw: unknown): Promise<void> {
    const message = parseSettingsWebMsg(raw);
    switch (message.kind) {
      case "ready":
        if (message.schema !== SETTINGS_SCHEMA) {
          this.options.logger.warn(`[settings] the webview speaks schema ${String(message.schema)}`);
        }
        this.ready = true;
        await this.sendSnapshot();
        return;
      case "invalid":
        this.options.logger.warn(`[settings] ignored a message from the webview: ${message.reason}`);
        if (message.reqId) {
          this.post({
            type: "reply",
            reqId: message.reqId,
            name: "tab.select",
            ok: false,
            error: { code: "invalid-input", message: message.reason },
          });
        }
        return;
      case "intent": {
        const result = await this.options.backend.handle(message.name, message.payload);
        if (result.ok) {
          this.post({
            type: "reply",
            reqId: message.reqId,
            name: message.name,
            ok: true,
            data: result.data,
          } as SettingsHostMsg);
        } else {
          this.post({ type: "reply", reqId: message.reqId, name: message.name, ok: false, error: result.error });
        }
        return;
      }
    }
  }

  private changeVisibility(visible: boolean): void {
    this.visible = visible;
    if (visible && this.ready && this.needsSnapshot) void this.sendSnapshot();
  }

  private patch(message: PatchMsg): void {
    if (!this.ready) return;
    if (!this.visible) {
      this.needsSnapshot = true;
      return;
    }
    if (this.snapshotting) {
      this.buffered.push(message);
      return;
    }
    if (this.needsSnapshot) return;
    this.post(message);
  }

  private async sendSnapshot(): Promise<void> {
    if (this.disposed) return;
    if (!this.visible) {
      this.needsSnapshot = true;
      return;
    }
    this.needsSnapshot = false;
    this.snapshotting = true;
    this.buffered = [];
    let snapshot: SettingsSnapshot;
    try {
      snapshot = await this.options.backend.snapshot();
    } catch (error) {
      this.snapshotting = false;
      this.needsSnapshot = true;
      this.options.logger.error(`[settings] could not build the settings snapshot: ${String(error)}`);
      return;
    }
    if (this.disposed) return;
    this.snapshotting = false;
    this.post({ type: "snapshot", snapshot });
    const later = this.buffered.filter((patch) => patch.rev > snapshot.rev).sort((a, b) => a.rev - b.rev);
    this.buffered = [];
    for (const patch of later) this.post(patch);
    if (this.pendingTab) {
      this.post({ type: "reveal", tab: this.pendingTab });
      this.pendingTab = undefined;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// SettingsPanel (VS Code)
// ---------------------------------------------------------------------------------------------------------

export interface SettingsPanelDeps {
  extensionUri: vscode.Uri;
  extensionVersion: string;
  logger: Logger;
  readUi(): UiState;
  controller: SettingsController;
}

function panelPort(panel: vscode.WebviewPanel): SettingsPort {
  let last = panel.visible;
  return {
    postMessage: (message) => panel.webview.postMessage(message),
    onDidReceiveMessage: (listener) => panel.webview.onDidReceiveMessage(listener),
    get visible() {
      return panel.visible;
    },
    onDidChangeVisibility: (listener) =>
      panel.onDidChangeViewState(() => {
        if (panel.visible === last) return;
        last = panel.visible;
        listener(last);
      }),
  };
}

/** The settings editor tab: at most one, revealed when it exists. */
export class SettingsPanel implements vscode.Disposable {
  private readonly deps: SettingsPanelDeps;
  private readonly env: WebviewEnvironment;
  private panel: vscode.WebviewPanel | undefined;
  private link: SettingsLink | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(deps: SettingsPanelDeps) {
    this.deps = deps;
    this.env = {
      extensionUri: deps.extensionUri,
      extensionVersion: deps.extensionVersion,
      logger: deps.logger,
      readUi: deps.readUi,
    };
  }

  register(): this {
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(SETTINGS_PANEL_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state: unknown) => {
          const tab =
            state !== null && typeof state === "object" ? toSettingsTab((state as { tab?: unknown }).tab) : undefined;
          this.setup(panel, tab);
        },
      }),
    );
    return this;
  }

  /** Opens (or reveals) the panel, on `tab` when given (the chat's `webSearch` is accepted too). */
  open(tab?: SettingsTab | ChatSettingsTab): void {
    const target = toSettingsTab(tab);
    if (this.panel) {
      this.panel.reveal(this.panel.viewColumn, false);
      if (target) this.link?.reveal(target);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      SETTINGS_PANEL_VIEW_TYPE,
      vscode.l10n.t("Pi Atelier Settings"),
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { ...webviewOptions(this.deps.extensionUri), retainContextWhenHidden: true, enableFindWidget: true },
    );
    this.setup(panel, target ?? this.deps.controller.selectedTab);
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.link?.dispose();
    this.panel?.dispose();
    this.link = undefined;
    this.panel = undefined;
  }

  private setup(panel: vscode.WebviewPanel, tab: SettingsTab | undefined): void {
    if (this.panel && this.panel !== panel) {
      // A second restored panel (should not happen): keep one.
      panel.dispose();
      this.panel.reveal(this.panel.viewColumn, false);
      return;
    }
    panel.webview.options = webviewOptions(this.deps.extensionUri);
    panel.title = vscode.l10n.t("Pi Atelier Settings");
    renderWebview(panel.webview, this.env, "settings", "editor");
    this.panel = panel;
    this.link = new SettingsLink({
      port: panelPort(panel),
      backend: this.deps.controller,
      logger: this.deps.logger,
      ...(tab ? { initialTab: tab } : {}),
    });
    const onDispose = panel.onDidDispose(() => {
      onDispose.dispose();
      this.link?.dispose();
      this.link = undefined;
      this.panel = undefined;
    });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Activation (VS Code)
// ---------------------------------------------------------------------------------------------------------

export interface SettingsActivationDeps {
  logger: Logger;
  extensionVersion: string;
  readUi(): UiState;
  models: ModelServicesApi;
  web: WebServices;
  mcp: McpServicesApi;
  /** `launcher.locate` */
  locatePi: PiLauncher["locate"];
  /** Pi's agent directory as the Pi child sees it. */
  agentDir(): string;
  /** The workspace folder the project settings are about (multi-root: the focused chat's). Default: the first. */
  projectFolder?(): string | undefined;
  showLogs(): void;
  checkpoints?: CheckpointsPort;
}

export interface SettingsActivation {
  panel: SettingsPanel;
  controller: SettingsController;
  disposables: vscode.Disposable[];
}

/** The modal's question and its confirming button for an action that cannot be undone. */
function destructiveQuestion(action: DestructiveAction): { message: string; button: string } {
  switch (action.kind) {
    case "clear-checkpoints":
      return {
        message: vscode.l10n.t("Delete the checkpoints of every chat? No chat can restore code from them afterwards."),
        button: vscode.l10n.t("Delete Checkpoints"),
      };
    case "remove-endpoint":
      return {
        message: vscode.l10n.t("Remove the model server {0} from the list?", action.origin),
        button: vscode.l10n.t("Remove"),
      };
    case "delete-key":
      return {
        message: vscode.l10n.t(
          "Delete the API key for {0} from VS Code's secret storage? It cannot be shown again.",
          action.what,
        ),
        button: vscode.l10n.t("Delete Key"),
      };
    case "discard-changes":
      return {
        message:
          action.count === 1
            ? vscode.l10n.t("Discard 1 unsaved change?")
            : vscode.l10n.t("Discard {0} unsaved changes?", action.count),
        button: vscode.l10n.t("Discard"),
      };
  }
}

/** Workspace state under the same key prefix the chat sessions use (`piAtelier.approval.rules.v1`). */
function prefixedStore(memento: vscode.Memento, prefix: string): KeyValueStore {
  return {
    get: <T>(key: string) => memento.get<T>(prefix + key),
    set: (key, value) => Promise.resolve(memento.update(prefix + key, value)),
  };
}

/** Which snapshot sections a change of `piAtelier.<prefix>` settings affects. */
const CONFIG_SECTIONS: readonly [string, SettingsSection[]][] = [
  ["web", ["web"]],
  ["approval", ["permissions"]],
  ["checkpoints", ["permissions", "advanced"]],
  ["pi", ["pi", "advanced"]],
  ["guard", ["advanced"]],
  ["local", ["models", "advanced"]],
];

export function activateSettingsPanel(
  context: vscode.ExtensionContext,
  deps: SettingsActivationDeps,
): SettingsActivation {
  const section = () => vscode.workspace.getConfiguration(NS);
  const config: SettingsConfigPort = {
    get: (key) => section().get<unknown>(key),
    update: (key, value) => Promise.resolve(section().update(key, value, vscode.ConfigurationTarget.Global)),
  };
  const workspace = (): WorkspaceInfo => {
    const folder = deps.projectFolder ? deps.projectFolder() : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return {
      ...(folder ? { folder } : {}),
      trusted: vscode.workspace.isTrusted,
      projectTrusted: folder ? readProjectTrust(deps.agentDir(), folder).trusted : null,
    };
  };
  const { mcp, web, models } = deps;

  const controller = new SettingsController({
    logger: deps.logger,
    confirmPrivileged: async (changes) => {
      const change = vscode.l10n.t("Change");
      const choice = await showWarningMessage(
        vscode.l10n.t("Change these Pi Atelier settings?"),
        {
          modal: true,
          detail: `${changes.map((c) => `${c.setting} = ${c.value}`).join("\n")}\n\n${vscode.l10n.t(
            "They decide which program runs as Pi, what it loads, or how much runs without asking.",
          )}`,
        },
        change,
      );
      return choice === change;
    },
    confirmDestructive: async (action) => {
      const { message, button } = destructiveQuestion(action);
      const choice = await showWarningMessage(
        message,
        { modal: true, detail: vscode.l10n.t("This cannot be undone.") },
        button,
      );
      return choice === button;
    },
    locale: vscode.env.language,
    models,
    web,
    mcp: {
      tab: () => mcp.tab(),
      handleIntent: mcp.handleIntent,
      applyProposal: (proposal) => mcp.applyProposal(proposal),
      proposePreset: (presetId, choices) => mcp.service.proposePreset(presetId, choices),
      storeSecret: (variable, value) => mcp.service.storeSecret(variable, value),
      discard: (proposal) => mcp.service.discard(proposal),
      filePath: (kind) => (kind === "mcp.json" ? mcp.service.userFilePath() : mcp.service.projectFilePath()),
    },
    config,
    pi: async () => {
      const agentDir = deps.agentDir();
      const located = await deps.locatePi();
      if (located.ok) {
        return { found: true, path: located.binary.path, version: located.binary.version, supported: true, agentDir };
      }
      const failure = located.failure;
      switch (failure.reason) {
        case "tooOld":
          return { found: true, path: failure.found.path, version: failure.found.version, supported: false, agentDir };
        case "notExecutable":
          return { found: true, path: failure.path, supported: false, agentDir };
        default:
          return { found: false, supported: false, agentDir };
      }
    },
    workspace,
    rules: {
      workspace: prefixedStore(context.workspaceState, `${NS}.`),
      user: prefixedStore(context.globalState, `${NS}.`),
    },
    protectedPaths: () => hostProtectedGlobs(os.homedir()),
    ...(deps.checkpoints ? { checkpoints: deps.checkpoints } : {}),
    openFile: async (file) => {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file), { preview: false });
    },
    showLogs: deps.showLogs,
    openVsCodeSettings: async (key) => {
      await vscode.commands.executeCommand("workbench.action.openSettings", key);
    },
  });

  const panel = new SettingsPanel({
    extensionUri: context.extensionUri,
    extensionVersion: deps.extensionVersion,
    logger: deps.logger,
    readUi: deps.readUi,
    controller,
  }).register();

  const disposables: vscode.Disposable[] = [panel, new vscode.Disposable(() => controller.dispose())];
  disposables.push(
    mcp.onDidChange(() => controller.invalidate(["mcp", "web"])),
    web.onDidChangeLaunchEnv(() => controller.invalidate(["web"])),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(NS)) return;
      const sections = new Set<SettingsSection>();
      for (const [prefix, affected] of CONFIG_SECTIONS) {
        if (event.affectsConfiguration(`${NS}.${prefix}`)) for (const s of affected) sections.add(s);
      }
      controller.invalidate(sections);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => controller.invalidate(["workspace", "permissions", "mcp"])),
    vscode.workspace.onDidChangeWorkspaceFolders(() => controller.invalidate(["workspace", "mcp", "permissions"])),
  );

  // Pi's files change from the CLI and from the services' QuickPick commands too.
  try {
    const agentDir = deps.agentDir();
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(agentDir), "{models,settings,mcp,trust}.json"),
    );
    const onFile = (uri: vscode.Uri) => {
      const name = path.basename(uri.fsPath);
      if (name === "mcp.json") controller.invalidate(["mcp", "web"]);
      else if (name === "trust.json") controller.invalidate(["workspace", "mcp"]);
      else controller.invalidate(["models"]);
    };
    const project = vscode.workspace.createFileSystemWatcher("**/.pi/mcp.json");
    const onProject = () => controller.invalidate(["mcp", "web"]);
    disposables.push(
      watcher,
      watcher.onDidChange(onFile),
      watcher.onDidCreate(onFile),
      watcher.onDidDelete(onFile),
      project,
      project.onDidChange(onProject),
      project.onDidCreate(onProject),
      project.onDidDelete(onProject),
    );
  } catch (error) {
    deps.logger.warn(`[settings] cannot watch Pi's configuration files: ${String(error)}`);
  }

  return { panel, controller, disposables };
}
