// Secrets in VS Code SecretStorage, shared by every service that needs one (web search keys, model endpoint
// keys, MCP variables), and the environment handed to the Pi child process for the web tools.
//
// API (no `vscode` import; `context.secrets` satisfies `SecretBackend` as it is):
//
//   const secrets = new SecretStore(context.secrets);
//   await secrets.get(name)            -> string | undefined
//   await secrets.set(name, value)     (an empty value deletes)
//   await secrets.delete(name)
//   await secrets.has(name)            -> boolean
//   secrets.onDidChange((name) => …)   -> { dispose() }   our names only, from this window or another one
//
//   Web search keys:  getWebKey(provider) / setWebKey(provider, key) / clearWebKey(provider)
//                     webKeyStatus(secrets, provider, settings, env) -> WebKeyStatus (never the value)
//   Pi launch env:    buildWebLaunchEnv(secrets, settings) -> Record<string, string> for SessionDeps.getLaunchEnv
//
// Names are `[A-Za-z0-9._:/@-]{1,256}` and are stored under the key `piAtelier.secret.<name>`. Reserved:
// `web.<provider>` (web search keys). Suggested for other areas: `models.<origin>` for endpoint keys (e.g. `models.http://127.0.0.1:8080`),
// `mcp.<server>.<VARIABLE>` for MCP variables.
//
// Rules: never log a value, never send one to a webview (send `has()` / `WebKeyStatus` instead). A value reaches
// Pi either in the one-time secrets file (the web keys: the session moves the `PIA_*` key variables of the launch
// environment into it, src/host/pi/secretsFile.ts) or, for MCP variables that Pi resolves itself, in its
// environment, where the agent's commands can read it (docs/design/services.md §5.8, §6.4).

import { NS } from "@shared/identity";
import type { WebKeyStatus } from "@shared/protocol/settings";
import {
  encodeWebRuntimeConfig,
  WEB_CONFIG_ENV,
  WEB_ENV,
  type WebProviderId,
  type WebRuntimeConfig,
  type WebSettings,
} from "@shared/web";

/** The parts of `vscode.SecretStorage` used here. */
export interface SecretBackend {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  onDidChange?: (listener: (event: { key: string }) => unknown) => { dispose(): unknown };
}

export interface DisposableLike {
  dispose(): void;
}

/** Storage key prefix inside SecretStorage. */
export const SECRET_KEY_PREFIX = `${NS}.secret.`;

const NAME_PATTERN = /^[A-Za-z0-9._:/@-]{1,256}$/;

export function isValidSecretName(name: string): boolean {
  return NAME_PATTERN.test(name);
}

function storageKey(name: string): string {
  if (!isValidSecretName(name)) throw new Error(`invalid secret name: ${JSON.stringify(name)}`);
  return `${SECRET_KEY_PREFIX}${name}`;
}

/** Providers that need an API key (SearXNG needs only a URL, which is a setting). */
export type KeyedWebProvider = Exclude<WebProviderId, "searxng">;
export const KEYED_WEB_PROVIDERS: readonly KeyedWebProvider[] = ["brave", "tavily", "exa"];

export function isKeyedWebProvider(provider: WebProviderId): provider is KeyedWebProvider {
  return provider !== "searxng";
}

/** Secret name of a web search key. */
export function webKeyName(provider: KeyedWebProvider): string {
  return `web.${provider}`;
}

export class SecretStore {
  private readonly listeners = new Set<(name: string) => void>();
  private readonly backendSubscription: { dispose(): unknown } | undefined;

  constructor(private readonly backend: SecretBackend) {
    this.backendSubscription = backend.onDidChange?.((event) => {
      if (event.key.startsWith(SECRET_KEY_PREFIX)) this.emit(event.key.slice(SECRET_KEY_PREFIX.length));
    });
  }

  private emit(name: string): void {
    for (const listener of [...this.listeners]) listener(name);
  }

  async get(name: string): Promise<string | undefined> {
    const value = await this.backend.get(storageKey(name));
    return value === undefined || value === "" ? undefined : value;
  }

  async has(name: string): Promise<boolean> {
    return (await this.get(name)) !== undefined;
  }

  /** Stores a value (trimmed). An empty value deletes the secret. */
  async set(name: string, value: string): Promise<void> {
    const trimmed = value.trim();
    if (trimmed === "") {
      await this.delete(name);
      return;
    }
    await this.backend.store(storageKey(name), trimmed);
    // SecretStorage reports changes made in this window too; emit here only for backends that cannot.
    if (!this.backend.onDidChange) this.emit(name);
  }

  async delete(name: string): Promise<void> {
    await this.backend.delete(storageKey(name));
    if (!this.backend.onDidChange) this.emit(name);
  }

  /** Called with the name of a secret that was stored or deleted. */
  onDidChange(listener: (name: string) => void): DisposableLike {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  getWebKey(provider: KeyedWebProvider): Promise<string | undefined> {
    return this.get(webKeyName(provider));
  }

  setWebKey(provider: KeyedWebProvider, key: string): Promise<void> {
    return this.set(webKeyName(provider), key);
  }

  clearWebKey(provider: KeyedWebProvider): Promise<void> {
    return this.delete(webKeyName(provider));
  }

  dispose(): void {
    this.listeners.clear();
    this.backendSubscription?.dispose();
  }
}

type Env = Record<string, string | undefined>;

function present(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/**
 * Whether a web provider is usable, without revealing anything else. SecretStorage wins; otherwise a
 * variable in the host's own environment counts (Pi inherits it). For SearXNG the URL setting counts.
 */
export async function webKeyStatus(
  secrets: SecretStore,
  provider: WebProviderId,
  settings: Pick<WebSettings, "searxngUrl">,
  env: Env = process.env,
): Promise<WebKeyStatus> {
  const names = WEB_ENV[provider];
  const inEnvironment = present(env[names.primary]) || present(env[names.fallback]);
  if (isKeyedWebProvider(provider)) {
    if (await secrets.getWebKey(provider)) return { set: true, source: "secret-storage" };
    return inEnvironment ? { set: true, source: "environment" } : { set: false, source: null };
  }
  if (present(settings.searxngUrl)) return { set: true, source: null };
  return inEnvironment ? { set: true, source: "environment" } : { set: false, source: null };
}

/** `PIA_WEB_CONFIG`: the contract's `WebRuntimeConfig` plus `enabled` (read by the web extension's env.ts). */
export function encodeWebLaunchConfig(settings: WebSettings): string {
  const config = JSON.parse(encodeWebRuntimeConfig(settings)) as WebRuntimeConfig;
  return JSON.stringify({ ...config, enabled: settings.enabled });
}

/**
 * Variables for a Pi launch (`SessionDeps.getLaunchEnv`): the web settings as JSON, the key of the active
 * provider only (least exposure; changing the provider needs a restart anyway) and the SearXNG URL. The key and
 * the URL do not stay in Pi's environment: the session hands them over in the one-time secrets file
 * (`SessionDeps.handOffSecrets`). The web extension deletes every `PIA_*` variable from its process after reading.
 * When the tools are disabled, only the settings are passed (they tell the extension to stay off).
 */
export async function buildWebLaunchEnv(secrets: SecretStore, settings: WebSettings): Promise<Record<string, string>> {
  const env: Record<string, string> = { [WEB_CONFIG_ENV]: encodeWebLaunchConfig(settings) };
  if (!settings.enabled) return env;
  if (isKeyedWebProvider(settings.provider)) {
    const key = await secrets.getWebKey(settings.provider);
    if (key) env[WEB_ENV[settings.provider].primary] = key;
  }
  const searxngUrl = settings.searxngUrl?.trim();
  if (searxngUrl) env[WEB_ENV.searxng.primary] = searxngUrl;
  return env;
}
