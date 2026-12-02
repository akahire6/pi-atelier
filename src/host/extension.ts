// Composition root: builds the logger, settings readers, HostActions, the Pi launcher, the bridge and session
// factories, the chat registry and the chat surfaces, and registers commands and context keys.

import { randomBytes } from "node:crypto";
import path from "node:path";
import { NS, PRODUCT_NAME } from "@shared/identity";
import * as vscode from "vscode";
import { createHostActions } from "./actions";
import { createHostBridge } from "./bridge";
import { createConfigReaders, onDidChangeConfig, setUiPref } from "./config";
import { createLogger } from "./log";
import { createPiLauncher } from "./pi";
import type { KeyValueStore } from "./ports";
import { createChatSessionFactory } from "./session";
import { ChatHub, CONTEXT_KEYS } from "./webview/chatHub";
import { registerChatCommands } from "./webview/commands";
import { installPiExtensions } from "./webview/piExtensions";
import { ChatRegistry } from "./webview/registry";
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

export function activate(context: vscode.ExtensionContext): void {
  const log = createLogger();
  context.subscriptions.push(log);
  const version = String((context.extension.packageJSON as { version?: unknown }).version ?? "0.0.0");
  log.info(`${PRODUCT_NAME} ${version} starting (VS Code ${vscode.version}, ${process.platform}-${process.arch})`);

  const config = createConfigReaders();
  const launcher = createPiLauncher({ getSettings: config.pi, logger: log, minimumVersion: MIN_PI_VERSION });
  const locatePi = async () => {
    const located = await launcher.locate();
    return located.ok ? located.binary.path : undefined;
  };

  const host = createHostActions({
    extensionId: context.extension.id,
    logger: log,
    showLogs: () => log.show(),
    piSettings: config.pi,
    locatePi,
  });
  context.subscriptions.push(host);

  let extensionPaths: string[] | undefined;
  const getExtensionPaths = (): string[] => {
    if (extensionPaths) return extensionPaths;
    try {
      const installed = installPiExtensions({
        sourceDir: path.join(context.extensionPath, "dist", "pi-extensions"),
        targetRoot: path.join(context.globalStorageUri.fsPath, "pi-ext"),
      });
      log.info(`Pi extensions: ${installed.dir}`);
      extensionPaths = installed.paths;
      return installed.paths;
    } catch (err) {
      log.error(`could not prepare the bundled Pi extensions: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  };

  const factory = createChatSessionFactory({
    launcher,
    createBridge: createHostBridge,
    actions: host.actions,
    logger: log,
    getExtensionPaths,
    getConfig: config.session,
    // Restricted Mode: sessions never auto-approve and never load project `.pi` resources (core.md 10.4).
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    storage: prefixedStore(context.workspaceState, `${NS}.session.`),
    randomHex: (bytes: number) => randomBytes(bytes).toString("hex"),
  });

  registry = new ChatRegistry({ factory, store: prefixedStore(context.workspaceState, `${NS}.`), logger: log });
  const hub = new ChatHub({
    extensionUri: context.extensionUri,
    extensionVersion: version,
    vscodeVersion: vscode.version,
    registry,
    logger: log,
    readUi: () => ({ config: config.ui(), theme: currentTheme() }),
    preferredLocation: config.preferredLocation,
    setPref: setUiPref,
  }).register();
  context.subscriptions.push(hub, ...registerChatCommands({ hub, actions: host.actions, logger: log }));

  const detectPi = () => {
    void launcher.locate().then(
      (located) => {
        hub.setContext(CONTEXT_KEYS.piFound, located.ok);
        if (located.ok) log.info(`Pi ${located.binary.version} at ${located.binary.path} (${located.binary.source})`);
        else log.warn(`Pi was not found or cannot be used: ${located.failure.reason}`);
      },
      (err: unknown) => log.error(`looking for Pi failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  };
  detectPi();

  context.subscriptions.push(
    onDidChangeConfig((change) => {
      if (change.pi) {
        launcher.invalidate();
        detectPi();
      }
      if (change.ui) hub.refreshUi();
      if (change.location) hub.updateLocationContext();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      log.info("the workspace is now trusted; chats started from now on may use every approval mode");
    }),
  );
  if (!vscode.workspace.isTrusted) log.info("Restricted Mode: chats are limited to the Ask and Plan modes");
}

export async function deactivate(): Promise<void> {
  const current = registry;
  registry = undefined;
  await current?.disposeAll();
}
