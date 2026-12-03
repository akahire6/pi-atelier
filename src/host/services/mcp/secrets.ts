// Secret values for MCP servers (services.md §6.4). An `env` or header value can be:
//
//   SecretStorage + `${VAR}`  We store the value and inject VAR into every Pi process we start
//                             (`getLaunchEnv`). Pi resolves `${VAR}` when it connects, so the variable stays
//                             in Pi's environment and the `bash` tool's children can read it. The Pi CLI in a
//                             terminal needs its own `export VAR=…`.
//   `!command`                Pi runs the command when it connects (for example the macOS Keychain:
//                             `security find-generic-password -s <service> -w`). Nothing secret is in the
//                             file or in Pi's environment; works for the CLI too. Recommended for credentials.
//   `${VAR}` only             The user provides VAR themselves (shell profile, `piAtelier.pi.env`).
//   literal                   Written into the file as is (escaped for Pi). Allowed, with a warning.
//
// Values never leave the host: the UI gets `describeConfigValue` results only, logs never contain them.

import { isReservedEnvName, storableEnvName } from "@shared/env";
import { describeConfigValue, envReference, escapeLiteralForPi, type McpServerConfig, toEnvName } from "@shared/mcp";
import type { McpSecretStore } from "./ports";

export type McpSecretChoice =
  | { kind: "secret-storage"; variable: string; value: string }
  | { kind: "command"; command: string }
  | { kind: "env-reference"; variable: string }
  | { kind: "literal"; value: string };

export interface ResolvedSecretChoice {
  /** What goes into `mcp.json`. */
  written: string;
  /** A value to put into SecretStorage under `variable`. */
  store?: { variable: string; value: string };
  /** The written value is a literal secret in a file shared with the Pi CLI. */
  literalWarning: boolean;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidVariableName(name: string): boolean {
  return ENV_NAME.test(name);
}

/**
 * A name a value may be stored under in SecretStorage, and so set in Pi's environment: valid, and not one that changes
 * how Pi, Node, the shell, git or the loader run, or that Pi Atelier uses itself (`@shared/env`, audit B-5).
 * Server-side env keys (what an MCP server process gets) are checked with `isValidVariableName` only.
 */
export function isStorableVariableName(name: string): boolean {
  return isValidVariableName(name) && !isReservedEnvName(name);
}

/**
 * Variable name for a server's key (`brave-search` + `api key` → `BRAVE_SEARCH_API_KEY`). Always derived from the
 * server name too, never the key alone: an imported file chooses its keys (`NODE_OPTIONS`, audit B-5). A reserved or
 * `taken` result gets an `MCP_` prefix and, if needed, a number.
 */
export function suggestVariableName(
  server: string,
  key: string,
  taken: (name: string) => boolean = () => false,
): string {
  const base = storableEnvName(toEnvName(`${server}_${key}`));
  let name = base;
  for (let n = 2; taken(name) || isReservedEnvName(name); n++)
    name = `${base.startsWith("MCP_") ? base : `MCP_${base}`}_${n}`;
  return name;
}

/** macOS Keychain lookup command for a generic password (`security add-generic-password -s <service> …`). */
export function keychainCommand(service: string, account?: string): string {
  const quote = (value: string) => (/^[A-Za-z0-9_.@:/-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);
  return `!security find-generic-password -s ${quote(service)}${account ? ` -a ${quote(account)}` : ""} -w`;
}

/**
 * What to write for a choice. `bearer` builds an `Authorization` header value (`Bearer <token>`); for a
 * command the shell prepends it (`!printf 'Bearer %s' "$(…)"`).
 */
export function resolveSecretChoice(choice: McpSecretChoice, options: { bearer?: boolean } = {}): ResolvedSecretChoice {
  const prefix = options.bearer ? "Bearer " : "";
  switch (choice.kind) {
    case "secret-storage":
      return {
        written: prefix + envReference(choice.variable),
        store: { variable: choice.variable, value: choice.value },
        literalWarning: false,
      };
    case "command": {
      const command = choice.command.trim().replace(/^!/, "");
      return { written: options.bearer ? `!printf 'Bearer %s' "$(${command})"` : `!${command}`, literalWarning: false };
    }
    case "env-reference":
      return { written: prefix + envReference(choice.variable), literalWarning: false };
    case "literal":
      return { written: escapeLiteralForPi(prefix + choice.value), literalWarning: true };
  }
}

/** The text Pi reads from a literal written by `escapeLiteralForPi` (`$$` → `$`, leading `$!` → `!`). */
export function unescapeLiteralFromPi(written: string): string {
  const body = written.startsWith("$!") ? written.slice(1) : written;
  return body.replace(/\$\$/g, "$");
}

/** Environment variables a configuration refers to (in `env`, `headers` and `oauth.clientSecret`). */
export function referencedVariables(config: McpServerConfig): string[] {
  const values: string[] = [];
  const record = config as unknown as Record<string, unknown>;
  for (const key of ["env", "headers"]) {
    const map = record[key];
    if (typeof map === "object" && map !== null) {
      for (const value of Object.values(map as Record<string, unknown>))
        if (typeof value === "string") values.push(value);
    }
  }
  const oauth = record.oauth as { clientSecret?: unknown } | undefined;
  if (typeof oauth?.clientSecret === "string") values.push(oauth.clientSecret);
  const names = new Set<string>();
  for (const value of values) {
    const info = describeConfigValue(value);
    if (info.kind === "env") for (const name of info.names) names.add(name);
  }
  return [...names];
}

/** Keys of `env` / `headers` whose values are literals (secrets in plain text, as far as we can tell). */
export function literalValueKeys(config: McpServerConfig): { env: string[]; headers: string[] } {
  const pick = (map: unknown): string[] =>
    typeof map === "object" && map !== null
      ? Object.entries(map as Record<string, unknown>)
          .filter(([, value]) => typeof value === "string" && describeConfigValue(value).kind === "literal")
          .map(([key]) => key)
      : [];
  const record = config as unknown as Record<string, unknown>;
  return { env: pick(record.env), headers: pick(record.headers) };
}

/** Environment injected into Pi processes: stored variables that enabled servers refer to. */
export async function buildLaunchEnv(
  secrets: McpSecretStore,
  servers: { config: McpServerConfig }[],
): Promise<Record<string, string>> {
  const wanted = new Set<string>();
  for (const { config } of servers) {
    if (config.enabled === false) continue;
    for (const name of referencedVariables(config)) wanted.add(name);
  }
  const env: Record<string, string> = {};
  for (const name of secrets.names()) {
    // Stored before the rule existed, or by hand: never set a reserved name in Pi's environment (audit B-5).
    if (!wanted.has(name) || isReservedEnvName(name)) continue;
    const value = await secrets.get(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Variables that servers refer to but that neither SecretStorage nor the given environment provides. */
export function missingVariables(config: McpServerConfig, available: (name: string) => boolean): string[] {
  return referencedVariables(config).filter((name) => !available(name));
}
