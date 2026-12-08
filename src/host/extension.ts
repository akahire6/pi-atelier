// Composition root: builds the logger, settings readers, HostActions, the Pi launcher, the bridge and session
// factories, the chat registry and the chat surfaces, and registers commands and context keys.

import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { NS, PRODUCT_NAME } from "@shared/identity";
import type { SettingsTab } from "@shared/protocol/intents";
import * as vscode from "vscode";
import { createHostActions, PI_INSTALL_URL } from "./actions";
import { createHostBridge } from "./bridge";
import { createCheckpointService } from "./checkpoint";
import { createConfigReaders, onDidChangeConfig, setPiPath, setUiPref } from "./config";
import { createVscodeIdeContext } from "./ide/vscodeIde";
import { createLogger } from "./log";
import { showInformationMessage, showWarningMessage } from "./notifications";
import { createPiLauncher, RECOMMENDED_PI_VERSION, shouldRecommendPiUpdate } from "./pi";
import { composeLaunchEnv } from "./pi/launchEnv";
import { ExtensionPathError } from "./pi/launcher";
import { piReadRoots } from "./pi/readRoots";
import { createSecretsHandoff } from "./pi/secretsFile";
import type { ChatSession, KeyValueStore, LaunchEnvOptions, PiLauncher } from "./ports";
import { resolveAgentDir } from "./services/agentDir";
import { activateMcpServices } from "./services/mcp/vscode";
import { activateModelServices } from "./services/models/vscode";
import { activateWebServices } from "./services/web";
import { createChatSessionFactory } from "./session";
import { createIncognitoFolders } from "./session/incognitoDir";
import { createTestApi, type PiAtelierTestApi } from "./testApi";
import { activateSessionViews } from "./views";
import type { SessionIndex } from "./views/sessionIndex";
import { ChatHub, CONTEXT_KEYS } from "./webview/chatHub";
import { registerChatCommands } from "./webview/commands";
import { installPiExtensions } from "./webview/piExtensions";
import { ChatRegistry } from "./webview/registry";
import { activateSettingsPanel } from "./webview/settingsPanel";
import { currentTheme } from "./webview/webviewContent";

/** Lowest supported Pi version (the pinned devDependency). */
const MIN_PI_VERSION = "1.0.2";

let registry: ChatRegistry | undefined;

/** Workspace state under a key prefix, so that each user of it has its own namespace. */
function prefixedStore(memento: vscode.Memento, prefix: string): KeyValueStore {
  return {
    get: <T>(key: string) => memento.get<T>(prefix + key),
    set: (key, value) => Promise.resolve(memento.update(prefix + key, value)),
  };
}

export function activate(context: vscode.ExtensionContext): PiAtelierTestApi | undefined {
  const log = createLogger();
  context.subscriptions.push(log);
  const testApi = createTestApi(log); // integration tests only (PIA_TEST_API=1); undefined otherwise
  const version = String((context.extension.packageJSON as { version?: unknown }).version ?? "0.0.0");
  log.info(`${PRODUCT_NAME} ${version} starting (VS Code ${vscode.version}, ${process.platform}-${process.arch})`);

  const config = createConfigReaders();
  const launcher = createPiLauncher({ getSettings: config.pi, logger: log, minimumVersion: MIN_PI_VERSION });
  const locatePi = async () => {
    const located = await launcher.locate();
    return located.ok ? located.binary.path : undefined;
  };
  // Assigned below; HostActions only use them from user actions, long after activation.
  let hub: ChatHub | undefined;
  let settingsPanel: { open(tab?: SettingsTab): void } | undefined;
  /** A scan for local model servers in the settings view's Models tab; resolves with the servers found. */
  let detectInSettings: (() => Promise<number>) | undefined;
  let sessionIndex: SessionIndex | undefined;
  /** How the rewind question names another chat: the Sessions view's title, else an open chat's name. */
  const sessionLabel = async (id: string): Promise<string | undefined> => {
    if (sessionIndex) {
      await sessionIndex.loaded().catch(() => {});
      const title = sessionIndex.titleOf(id);
      if (title) return title;
    }
    for (const session of registry?.sessions() ?? []) {
      const current = session.snapshot().session;
      if (current?.id === id && current.name) return current.name;
    }
    return undefined;
  };
  // One environment for every service that resolves Pi's agent directory: the one Pi gets (login shell, then
  // `piAtelier.pi.env`), so the MCP tab, the settings view and the approval roots name the files sessions read.
  // Until the login shell answered, the process environment and the setting stand in.
  let piEnv: Record<string, string | undefined> = { ...process.env, ...config.pi().env };
  let piEnvReady: Promise<void> = Promise.resolve();
  const refreshPiEnv = (): Promise<void> => {
    piEnvReady = launcher.environment().then(
      (env) => {
        piEnv = env;
      },
      (err: unknown) =>
        log.warn(`reading Pi's environment failed: ${err instanceof Error ? err.message : String(err)}`),
    );
    return piEnvReady;
  };
  const agentDir = () => resolveAgentDir({ env: piEnv });
  // The workspace folder the MCP tab and the settings view's project trust are about. A multi-root workspace has
  // several: the folder of the chat focused last (chats start in the active editor's folder), else the active
  // editor's, else the first.
  let focusedChatCwd: string | undefined;
  const projectFolder = (): string | undefined => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length <= 1) return folders[0]?.uri.fsPath;
    const folderOf = (uri: vscode.Uri | undefined) => (uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined);
    return (
      folderOf(focusedChatCwd ? vscode.Uri.file(focusedChatCwd) : undefined) ??
      folderOf(vscode.window.activeTextEditor?.document.uri) ??
      folders[0]
    )?.uri.fsPath;
  };
  // Folders Pi reads during normal work (skills, prompts, its bundled docs): reads there do not ask.
  let readRoots: string[] = [];
  const refreshReadRoots = async () => {
    await refreshPiEnv();
    readRoots = piReadRoots(agentDir(), await launcher.cliEnvironment().catch(() => undefined));
  };
  // Pi before 1.8.0 pins dependencies with published advisories: say so once per Pi version, without blocking.
  const PI_UPDATE_NOTICE_KEY = `${NS}.piUpdateRecommendedFor`;
  const recommendPiUpdate = (version: string) => {
    if (!shouldRecommendPiUpdate(version, context.globalState.get<string>(PI_UPDATE_NOTICE_KEY))) return;
    void context.globalState.update(PI_UPDATE_NOTICE_KEY, version);
    log.info(`Pi ${version} is older than ${RECOMMENDED_PI_VERSION}; recommending an update`);
    const howTo = vscode.l10n.t("How to Update");
    void showInformationMessage(
      vscode.l10n.t(
        "Pi {0} works with Pi Atelier, but versions before {1} depend on packages with known security advisories. Updating Pi is recommended.",
        version,
        RECOMMENDED_PI_VERSION,
      ),
      howTo,
    ).then((choice) => {
      if (choice === howTo) void vscode.env.openExternal(vscode.Uri.parse(PI_INSTALL_URL, true));
    });
  };
  const detectPi = () => {
    void refreshReadRoots();
    void launcher.locate().then(
      (located) => {
        hub?.setContext(CONTEXT_KEYS.piFound, located.ok);
        if (located.ok) {
          log.info(`Pi ${located.binary.version} at ${located.binary.path} (${located.binary.source})`);
          recommendPiUpdate(located.binary.version);
        } else log.warn(`Pi was not found or cannot be used: ${located.failure.reason}`);
      },
      (err: unknown) => log.error(`looking for Pi failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  };

  const host = createHostActions({
    extensionId: context.extension.id,
    logger: log,
    showLogs: () => log.show(),
    piSettings: config.pi,
    locatePi,
    revealChat: (chatKey) => void hub?.revealChat(chatKey),
    openSettingsPanel: (tab) => settingsPanel?.open(tab),
    detectModelServers: async () => (await detectInSettings?.()) ?? 0,
    sessionLabel,
    setPiPath,
    onPiPathChanged: () => {
      launcher.invalidate();
      detectPi();
    },
  });
  context.subscriptions.push(host);

  // Checked before every launch: an installed file that no longer matches the shipped one is put back (S7).
  let extensionDir: string | undefined;
  const getExtensionPaths = (): string[] => {
    try {
      const installed = installPiExtensions({
        sourceDir: path.join(context.extensionPath, "dist", "pi-extensions"),
        targetRoot: path.join(context.globalStorageUri.fsPath, "pi-ext"),
      });
      if (installed.dir !== extensionDir) log.info(`Pi extensions: ${installed.dir}`);
      extensionDir = installed.dir;
      if (installed.repaired.length > 0) {
        log.warn(`Pi extensions: replaced files that had been changed: ${installed.repaired.join(", ")}`);
      }
      return installed.paths;
    } catch (err) {
      log.error(`could not prepare the bundled Pi extensions: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  };

  // --- services: local models + guard, web tools, MCP ---------------------------------------------------
  // Chats are created further down; the services only call `forEachSession` long after activation.
  let forEachSession: (fn: (session: ChatSession) => void) => void = () => {};
  // Only the strongest follow-up is sent: a restart covers a reload, and a reload covers a model refresh.
  const applyFollowUps = (followUp: readonly ("refresh-models" | "reload-session" | "restart-session")[]) => {
    const strongest = (["restart-session", "reload-session", "refresh-models"] as const).find((change) =>
      followUp.includes(change),
    );
    if (!strongest) return;
    forEachSession((session) => session.applyConfigChange(strongest));
  };
  const piCli = () => launcher.cliEnvironment();
  /** The MCP variables a Pi launch gets (set once the MCP service exists): a `$NAME` model key may use one. */
  let launchVariables: (() => Promise<Record<string, string>>) | undefined;

  const models = activateModelServices(context, {
    logger: log,
    getPiCommand: async () => {
      const cli = await piCli();
      return cli ? { command: cli.command, prefixArgs: cli.prefixArgs } : undefined;
    },
    getPiEnvironment: async () => (await piCli())?.env ?? (await launcher.environment()),
    // `mcp` is created below (it uses this service's consent); checks run only after activation.
    getLaunchVariables: async () => (launchVariables ? launchVariables() : {}),
    // Every consented write (models.json, settings.json and, through the same consent flow, mcp.json).
    onConfigApplied: (proposal) => {
      applyFollowUps(proposal.followUp);
      void refreshModelConfigured();
    },
    // `Detect Local Model Servers` shows its results in the settings view.
    showDetection: async () => (await detectInSettings?.()) ?? 0,
  });
  // `piAtelier.modelConfigured` completes the walkthrough's model step once models.json has a model.
  const refreshModelConfigured = async (): Promise<void> => {
    try {
      const { models: configured } = await models.api.configured();
      await vscode.commands.executeCommand("setContext", `${NS}.modelConfigured`, configured.length > 0);
    } catch (error) {
      log.debug("reading models.json for the walkthrough failed", error);
    }
  };
  void refreshModelConfigured();
  context.subscriptions.push(
    vscode.commands.registerCommand(`${NS}.openWalkthrough`, () =>
      vscode.commands.executeCommand(
        "workbench.action.openWalkthrough",
        `${context.extension.id}#${NS}.gettingStarted`,
        false,
      ),
    ),
  );
  const web = activateWebServices(context, { logger: log });
  const mcp = activateMcpServices(context, {
    logger: log,
    consent: { review: (p) => models.api.review(p), applyConsented: (p) => models.api.applyConsented(p) },
    backupDir: path.join(context.globalStorageUri.fsPath, "config-backups"),
    resolvePiCli: async () => {
      const cli = await piCli();
      return cli ? { cli: { command: cli.command, prefixArgs: cli.prefixArgs }, env: cli.env } : undefined;
    },
    agentDir,
    projectFolder,
    // `Manage MCP Servers` opens the settings view's MCP tab (the QuickPick is `piAtelier.manageMcpQuick`).
    openSettings: () => settingsPanel?.open("mcp"),
  });
  launchVariables = () => mcp.api.getLaunchEnv();
  context.subscriptions.push(
    ...models.disposables,
    ...web.disposables,
    ...mcp.disposables,
    // New keys or web settings reach Pi only through a new process (the variables are read at startup).
    web.onDidChangeLaunchEnv(() => applyFollowUps(["restart-session"])),
    // mcp.json follow-ups come from the MCP service once `pi mcp list` accepted the file (or after a rollback);
    // the consent flow above does not send them. A changed MCP variable needs a new process as well.
    mcp.api.onDidWrite((event) => applyFollowUps(event.followUp)),
    mcp.api.onDidChangeLaunchEnv(() => applyFollowUps(["restart-session"])),
  );
  // The guard reads its settings when Pi starts: restart chats when they change.
  let guardEnv = JSON.stringify(models.api.guardLaunchEnv());
  const restartIfGuardChanged = () => {
    const next = JSON.stringify(models.api.guardLaunchEnv());
    if (next === guardEnv) return;
    guardEnv = next;
    log.info("the output guard settings changed; restarting chats so Pi uses them");
    applyFollowUps(["restart-session"]);
  };
  const settings = activateSettingsPanel(context, {
    logger: log,
    extensionVersion: version,
    readUi: () => ({ config: config.ui(), theme: currentTheme() }),
    models: models.api,
    web,
    mcp: mcp.api,
    locatePi: () => launcher.locate(),
    agentDir,
    projectFolder,
    showLogs: () => log.show(),
  });
  settingsPanel = settings.panel;
  detectInSettings = async () => {
    settings.panel.open("models");
    const result = await settings.controller.handle("models.detect", {});
    return result.ok ? result.data.endpoints.filter((e) => e.status === "ok" && e.models.length > 0).length : 0;
  };
  context.subscriptions.push(...settings.disposables);

  // MCP variables first: the host's own values win, and reserved names never get through (audit B-5).
  // An incognito chat's guard saves full outputs in the chat's private temporary folder (core.md §9.6).
  const getLaunchEnv = async (options?: LaunchEnvOptions): Promise<Record<string, string>> => {
    // The MCP variables come from the agent directory sessions use: wait for Pi's environment first.
    await piEnvReady;
    return composeLaunchEnv({
      mcp: await mcp.api.getLaunchEnv(),
      web: await web.getLaunchEnv(),
      guard: models.api.guardLaunchEnv(options?.tempDir ? path.join(options.tempDir, "tool-output") : undefined),
    });
  };

  // Checkpoints (rewind) and the editor context behind attachments and @ mentions.
  const checkpoints = createCheckpointService({
    storageDir: context.globalStorageUri.fsPath,
    logger: log,
    // Records of sessions whose files are gone are collected; undefined (unknown) keeps every session's records.
    liveSessionIds: async (cwd) => sessionIndex?.liveSessionIds(cwd),
  });
  const ide = createVscodeIdeContext({ logger: log });
  context.subscriptions.push({ dispose: () => checkpoints.dispose() }, ide);

  // The bridge token and the web keys reach Pi in one-time files (0600, private 0700 folder), not in its
  // environment, which the agent's commands could read. The folder goes away with the extension host.
  const secretsHandoff = createSecretsHandoff({ logger: log });
  const removeSecretsFolder = () => secretsHandoff.disposeAll();
  process.once("exit", removeSecretsFolder);
  context.subscriptions.push({
    dispose: () => {
      process.removeListener("exit", removeSecretsFolder);
      removeSecretsFolder();
    },
  });

  // Incognito chats: one private temporary folder each, deleted with the chat; a crashed window's are swept here.
  const incognitoFolders = createIncognitoFolders();
  void incognitoFolders.sweep();
  const removeIncognitoFolders = () => incognitoFolders.disposeAllSync();
  process.once("exit", removeIncognitoFolders);
  context.subscriptions.push({
    dispose: () => {
      process.removeListener("exit", removeIncognitoFolders);
      removeIncognitoFolders();
    },
  });

  // Pi cannot load the bundled extensions from a folder whose path has a non-ASCII space (audit 2026-12-08, M5). The
  // chat shows the launcher's explanation; the first time, a notification also says it in the user's language.
  let extensionPathNoticeShown = false;
  const sessionLauncher: PiLauncher = {
    locate: () => launcher.locate(),
    invalidate: () => launcher.invalidate(),
    cliEnvironment: () => launcher.cliEnvironment(),
    launch: (options) =>
      launcher.launch(options).catch((error: unknown) => {
        if (error instanceof ExtensionPathError && !extensionPathNoticeShown) {
          extensionPathNoticeShown = true;
          void showWarningMessage(
            vscode.l10n.t(
              "Pi cannot load Pi Atelier's extensions from {0}: the path has a non-ASCII space (such as a full-width space in the user name), which Pi changes to an ASCII space. Start VS Code with --user-data-dir set to a folder whose path has no such space.",
              error.extensionDir,
            ),
          );
        }
        throw error;
      }),
  };

  const factory = createChatSessionFactory({
    getLaunchEnv,
    handOffSecrets: (env) => secretsHandoff.handOff(env),
    incognitoFolders,
    checkpoints,
    ide,
    launcher: sessionLauncher,
    createBridge: createHostBridge,
    actions: host.actions,
    logger: log,
    getExtensionPaths,
    getConfig: config.session,
    piReadRoots: () => readRoots,
    // Restricted Mode: sessions never auto-approve and never load project `.pi` resources (core.md 10.4).
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    workspaceFolders: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    homeDir: os.homedir(),
    // Approval rules: `piAtelier.approval.rules.v1` in workspaceState (workspace scope) and globalState (user).
    workspaceStorage: prefixedStore(context.workspaceState, `${NS}.`),
    userStorage: prefixedStore(context.globalState, `${NS}.`),
    randomHex: (bytes: number) => randomBytes(bytes).toString("hex"),
  });

  const chats = new ChatRegistry({ factory, store: prefixedStore(context.workspaceState, `${NS}.`), logger: log });
  registry = chats;
  forEachSession = (fn) => {
    for (const session of chats.sessions()) fn(session);
  };
  hub = new ChatHub({
    extensionUri: context.extensionUri,
    extensionVersion: version,
    vscodeVersion: vscode.version,
    registry: chats,
    logger: log,
    readUi: () => ({ config: config.ui(), theme: currentTheme() }),
    preferredLocation: config.preferredLocation,
    setPref: setUiPref,
  }).register();
  context.subscriptions.push(hub, ...registerChatCommands({ hub, actions: host.actions, logger: log }));
  // Multi-root: the settings view follows the focused chat's folder (its `.pi/mcp.json` and trust).
  context.subscriptions.push(
    hub.onDidChangeTarget((session) => {
      if (!session || session.cwd === focusedChatCwd) return;
      const before = projectFolder();
      focusedChatCwd = session.cwd;
      if (projectFolder() !== before) settings.controller.invalidate(["workspace", "mcp"]);
    }),
  );
  const views = activateSessionViews({
    hub,
    registry: chats,
    launcher,
    logger: log,
    piEnvironment: async () => (await launcher.cliEnvironment())?.env ?? (await launcher.environment()),
    piExtraArgs: () => config.pi().extraArgs,
    preferredLocation: config.preferredLocation,
    store: prefixedStore(context.workspaceState, `${NS}.`),
  });
  sessionIndex = views.index;
  context.subscriptions.push(...views.disposables);

  detectPi();

  context.subscriptions.push(
    onDidChangeConfig((change) => {
      if (change.pi) {
        launcher.invalidate();
        detectPi();
      }
      if (change.ui) hub?.refreshUi();
      if (change.location) hub?.updateLocationContext();
      if (change.guard) restartIfGuardChanged();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      log.info(
        "the workspace is now trusted: every approval mode is available; Pi loads project resources on its next start",
      );
      for (const session of chats.sessions()) session.onWorkspaceTrustChanged(true);
    }),
  );
  if (!vscode.workspace.isTrusted) log.info("Restricted Mode: chats are limited to the Ask and Plan modes");
  return testApi?.attach({ hub, registry: chats });
}

export async function deactivate(): Promise<void> {
  const current = registry;
  registry = undefined;
  await current?.disposeAll();
}
