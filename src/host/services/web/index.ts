// VS Code adapter of the web tools service: settings (`piAtelier.web.*`), API keys in SecretStorage, the
// `piAtelier.setWebSearchKey` and `piAtelier.testWebSearch` commands, and the launch environment for Pi.
// Logic lives in ../secrets.ts, ./settings.ts and ./testSearch.ts.

import { NS } from "@shared/identity";
import type { WebKeyStatus, WebTestResult } from "@shared/protocol/settings";
import { WEB_ENV, WEB_PROVIDER_NAMES, WEB_PROVIDERS, type WebProviderId, type WebSettings } from "@shared/web";
import * as vscode from "vscode";
import type { Logger } from "../../ports";
import { buildWebLaunchEnv, isKeyedWebProvider, SecretStore, webKeyStatus } from "../secrets";
import { type ConfigGet, normalizeHttpUrl, readWebSettings, WEB_SETTING_KEYS, WEB_SETTINGS_SECTION } from "./settings";
import { runWebSearchTest } from "./testSearch";

export const WEB_COMMANDS = {
  setKey: `${NS}.setWebSearchKey`,
  test: `${NS}.testWebSearch`,
} as const;

export interface WebServiceDeps {
  logger: Logger;
  /** The host's environment, for "a key is set in the environment". Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Reuse an existing store (for example one shared with the MCP service). Default: a new one on `context.secrets`. */
  secrets?: SecretStore;
}

export interface WebServices {
  /** Push these into `context.subscriptions`. */
  disposables: vscode.Disposable[];
  /**
   * For `SessionDeps.getLaunchEnv`. Read on every launch. The session moves the key and the SearXNG URL into the
   * one-time secrets file (`SessionDeps.handOffSecrets`); only `PIA_WEB_CONFIG` stays in Pi's environment.
   */
  getLaunchEnv(): Promise<Record<string, string>>;
  secrets: SecretStore;
  readSettings(): WebSettings;
  keyStatus(): Promise<Record<WebProviderId, WebKeyStatus>>;
  setKey(provider: WebProviderId, key: string): Promise<void>;
  clearKey(provider: WebProviderId): Promise<void>;
  /** One real search with the stored key (the active provider by default). */
  test(provider?: WebProviderId): Promise<WebTestResult>;
  /** Keys or web settings changed. Running Pi processes keep the old values until they are restarted. */
  onDidChangeLaunchEnv: vscode.Event<void>;
}

function section(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(NS);
}

const get: ConfigGet = (key) => section().get<unknown>(key);
const getUserOnly: ConfigGet = (key) => {
  const inspected = section().inspect<unknown>(key);
  return inspected?.globalValue ?? inspected?.defaultValue;
};

function settingsNow(): WebSettings {
  return readWebSettings(get, vscode.workspace.isTrusted ? get : getUserOnly);
}

/** Localized explanation of a failed test (`WebTestResult.message` is a code). */
export function describeTestFailure(provider: WebProviderId, code: string | undefined): string {
  const name = WEB_PROVIDER_NAMES[provider];
  switch (code) {
    case "no-key":
      return vscode.l10n.t("No API key is set for {0}.", name);
    case "no-searxng-url":
      return vscode.l10n.t("No SearXNG URL is set.");
    case "unauthorized":
      return vscode.l10n.t("{0} rejected the API key.", name);
    case "rate-limited":
      return vscode.l10n.t("{0} is limiting requests. Try again later.", name);
    case "searxng-json-disabled":
      return vscode.l10n.t('SearXNG refused JSON output. Add "json" to search.formats in its settings.yml.');
    case "timeout":
      return vscode.l10n.t("{0} did not answer in time.", name);
    case "network":
      return vscode.l10n.t("Could not connect to {0}.", name);
    default: {
      const status = /^http-(\d+)$/.exec(code ?? "")?.[1];
      return status
        ? vscode.l10n.t("{0} answered with HTTP {1}.", name, status)
        : vscode.l10n.t("{0} sent an unexpected response.", name);
    }
  }
}

export function activateWebServices(context: vscode.ExtensionContext, deps: WebServiceDeps): WebServices {
  const { logger } = deps;
  const env = deps.env ?? process.env;
  const secrets = deps.secrets ?? new SecretStore(context.secrets);
  const changed = new vscode.EventEmitter<void>();
  const disposables: vscode.Disposable[] = [changed];
  if (!deps.secrets) disposables.push({ dispose: () => secrets.dispose() });

  disposables.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(WEB_SETTINGS_SECTION)) changed.fire();
    }),
  );
  const secretSubscription = secrets.onDidChange((name) => {
    if (name.startsWith("web.")) changed.fire();
  });
  disposables.push({ dispose: () => secretSubscription.dispose() });

  const setKey = async (provider: WebProviderId, key: string): Promise<void> => {
    if (!isKeyedWebProvider(provider)) throw new Error(`${provider} has no API key`);
    await secrets.setWebKey(provider, key);
    logger.info(`web: ${key.trim() === "" ? "removed" : "stored"} the ${WEB_PROVIDER_NAMES[provider]} API key`);
  };
  const clearKey = async (provider: WebProviderId): Promise<void> => {
    if (!isKeyedWebProvider(provider)) return;
    await secrets.clearWebKey(provider);
    logger.info(`web: removed the ${WEB_PROVIDER_NAMES[provider]} API key`);
  };

  const keyFor = async (provider: WebProviderId): Promise<string | undefined> => {
    if (!isKeyedWebProvider(provider)) return undefined;
    const names = WEB_ENV[provider];
    return (await secrets.getWebKey(provider)) ?? env[names.primary]?.trim() ?? env[names.fallback]?.trim();
  };

  const test = async (provider?: WebProviderId): Promise<WebTestResult> => {
    const settings = settingsNow();
    const target = provider ?? settings.provider;
    const apiKey = await keyFor(target);
    const searxngUrl = settings.searxngUrl ?? normalizeHttpUrl(env[WEB_ENV.searxng.fallback]);
    const result = await runWebSearchTest({
      provider: target,
      braveMode: settings.braveMode,
      ...(apiKey ? { apiKey } : {}),
      ...(searxngUrl ? { searxngUrl } : {}),
    });
    logger.info(
      `web: test search with ${WEB_PROVIDER_NAMES[target]}: ${result.state}` +
        (result.message ? ` (${result.message})` : "") +
        (result.latencyMs !== undefined ? ` in ${result.latencyMs} ms` : ""),
    );
    return result;
  };

  const keyStatus = async (): Promise<Record<WebProviderId, WebKeyStatus>> => {
    const settings = settingsNow();
    const entries = await Promise.all(
      WEB_PROVIDERS.map(async (id) => [id, await webKeyStatus(secrets, id, settings, env)] as const),
    );
    return Object.fromEntries(entries) as Record<WebProviderId, WebKeyStatus>;
  };

  // ---- piAtelier.setWebSearchKey ----------------------------------------------------------------
  const setKeyCommand = async (arg?: { provider?: WebProviderId }): Promise<void> => {
    const settings = settingsNow();
    const statuses = await keyStatus();
    let provider = arg?.provider && WEB_PROVIDERS.includes(arg.provider) ? arg.provider : undefined;
    if (!provider) {
      const picked = await vscode.window.showQuickPick(
        WEB_PROVIDERS.map((id) => ({
          id,
          label: WEB_PROVIDER_NAMES[id],
          description:
            id === settings.provider ? vscode.l10n.t("in use") : id === "brave" ? vscode.l10n.t("default") : undefined,
          detail: isKeyedWebProvider(id)
            ? statuses[id].set
              ? vscode.l10n.t("An API key is set.")
              : vscode.l10n.t("No API key yet.")
            : settings.searxngUrl
              ? vscode.l10n.t("Self-hosted: {0}", settings.searxngUrl)
              : vscode.l10n.t("Self-hosted, needs no key: enter the URL of your instance."),
        })),
        { title: vscode.l10n.t("Web search provider"), placeHolder: vscode.l10n.t("Choose the provider to configure") },
      );
      if (!picked) return;
      provider = picked.id;
    }
    const name = WEB_PROVIDER_NAMES[provider];

    if (isKeyedWebProvider(provider)) {
      const value = await vscode.window.showInputBox({
        title: vscode.l10n.t("{0} API key", name),
        prompt: vscode.l10n.t(
          "Stored in VS Code's secret storage and passed only to Pi Atelier's web tools. Leave empty to remove the stored key.",
        ),
        password: true,
        ignoreFocusOut: true,
        validateInput: (text) =>
          /\s/.test(text.trim()) ? vscode.l10n.t("An API key cannot contain spaces.") : undefined,
      });
      if (value === undefined) return;
      if (value.trim() === "") {
        if (!statuses[provider].set || statuses[provider].source !== "secret-storage") return;
        await clearKey(provider);
        void vscode.window.showInformationMessage(vscode.l10n.t("Removed the {0} API key.", name));
        return;
      }
      await setKey(provider, value);
    } else {
      const value = await vscode.window.showInputBox({
        title: vscode.l10n.t("SearXNG URL"),
        prompt: vscode.l10n.t(
          'Base URL of your SearXNG instance, for example http://127.0.0.1:8888. Its settings.yml must list "json" in search.formats.',
        ),
        value: settings.searxngUrl ?? "",
        ignoreFocusOut: true,
        validateInput: (text) =>
          text.trim() === "" || normalizeHttpUrl(text) ? undefined : vscode.l10n.t("Enter an http or https URL."),
      });
      if (value === undefined) return;
      await section().update(
        WEB_SETTING_KEYS.searxngUrl,
        normalizeHttpUrl(value) ?? "",
        vscode.ConfigurationTarget.Global,
      );
    }

    if (provider !== settings.provider) {
      const use = vscode.l10n.t("Use {0}", name);
      const answer = await vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Use {0} for web search? The current provider is {1}.",
          name,
          WEB_PROVIDER_NAMES[settings.provider],
        ),
        use,
      );
      if (answer === use) {
        await section().update(WEB_SETTING_KEYS.provider, provider, vscode.ConfigurationTarget.Global);
      }
    }
    void vscode.window.showInformationMessage(
      vscode.l10n.t("Saved. New chats use it; restart a running chat to apply it there."),
    );
  };

  // ---- piAtelier.testWebSearch ------------------------------------------------------------------
  const testCommand = async (): Promise<void> => {
    const provider = settingsNow().provider;
    const name = WEB_PROVIDER_NAMES[provider];
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Testing web search with {0}…", name) },
      () => test(provider),
    );
    if (result.state === "ok") {
      void vscode.window.showInformationMessage(
        vscode.l10n.t("Web search works: {0} answered in {1} ms.", name, String(result.latencyMs ?? 0)),
      );
      return;
    }
    const setKeyLabel = vscode.l10n.t("Set API key");
    const actions = result.message === "no-key" || result.message === "unauthorized" ? [setKeyLabel] : [];
    const answer = await vscode.window.showErrorMessage(
      vscode.l10n.t("Web search test failed: {0}", describeTestFailure(provider, result.message)),
      ...actions,
    );
    if (answer === setKeyLabel) await setKeyCommand({ provider });
  };

  const guard =
    <A extends unknown[]>(label: string, run: (...args: A) => Promise<void>) =>
    async (...args: A): Promise<void> => {
      try {
        await run(...args);
      } catch (error) {
        logger.error(`web: ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        void vscode.window.showErrorMessage(vscode.l10n.t("The web search command failed. See the log for details."));
      }
    };

  disposables.push(
    vscode.commands.registerCommand(WEB_COMMANDS.setKey, guard("setWebSearchKey", setKeyCommand)),
    vscode.commands.registerCommand(WEB_COMMANDS.test, guard("testWebSearch", testCommand)),
  );

  return {
    disposables,
    getLaunchEnv: () => buildWebLaunchEnv(secrets, settingsNow()),
    secrets,
    readSettings: settingsNow,
    keyStatus,
    setKey,
    clearKey,
    test,
    onDidChangeLaunchEnv: changed.event,
  };
}
