// MCP server configuration for Pi's built-in MCP support: the `mcp.json` data model, validation that
// mirrors Pi's own, conversion of other clients' configuration, and exposure defaults for local models.
// Pure data and pure functions; the host reads and writes the files and runs `pi mcp`.
// See docs/design/services.md, "MCP management".
//
// Source of truth for the schema and the validation rules:
//   node_modules/@earendil-works/pi-coding-agent/dist/core/mcp-servers.{d.ts,js}
//   node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/{config,cli}.js

import { storableEnvName } from "@shared/env";
import { isUnsafeKey } from "@shared/objectKeys";
import { type Matcher, starPatternMatcher } from "@shared/wildcard";

// ---------------------------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------------------------

export const MCP_EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;
/**
 * How a server's tools reach the model.
 *   codemode — Pi's default: callable from codemode scripts only, not declared to the model
 *   deferred — declared after `tool_search` finds them
 *   direct   — declared like built-in tools
 *   hidden   — registered but unreachable
 */
export type McpExposure = (typeof MCP_EXPOSURES)[number];

export interface McpServerCommon {
  /** Default: `codemode`. */
  exposure?: McpExposure;
  /** Per-tool override. Keys are tool names or `*` patterns; an exact name wins, then the first matching pattern. */
  toolExposure?: Record<string, McpExposure>;
  /** Default: true. */
  enabled?: boolean;
  /** Per-request timeout in seconds. Default: 60. */
  timeout?: number;
  /** One sentence shown in the system prompt for codemode / deferred servers. */
  description?: string;
}

export interface McpStdioServerConfig extends McpServerCommon {
  type?: "stdio";
  /** One executable, not a shell command line. */
  command: string;
  args?: string[];
  /** Values are resolved by Pi: `$NAME`, `${NAME}`, or a leading `!command`. */
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  callbackUrl?: string;
  scope?: string;
  clientName?: string;
  clientRegistration?: "dcr" | "cimd";
  authServerMetadataUrl?: string;
}

export interface McpHttpServerConfig extends McpServerCommon {
  type?: "http" | "streamable-http";
  url: string;
  /** Values are resolved by Pi like `env` values. */
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  /** Sends the token of a `/login` provider. Only allowed in the user-level file. */
  auth?: { provider: string };
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/** A project entry without `command`, `url` or `type`: adjusts a user-level server of the same name. */
export type McpOverrideEntry = Pick<McpServerCommon, "enabled" | "exposure" | "toolExposure">;

export type McpScope = "global" | "project";

/** The shape of `~/.pi/agent/mcp.json` and `.pi/mcp.json`. Strict JSON: Pi parses it with `JSON.parse`. */
export interface McpJsonFile {
  mcpServers?: Record<string, unknown>;
  /** Default true: Pi activates codemode when a server with `codemode` exposure connects. */
  autoEnableCodemode?: boolean;
  [key: string]: unknown;
}

export function isHttpServer(config: McpServerConfig): config is McpHttpServerConfig {
  return typeof (config as McpHttpServerConfig).url === "string";
}

// ---------------------------------------------------------------------------------------------
// `pi mcp list --json`
// ---------------------------------------------------------------------------------------------

export type McpConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "needs-auth"
  | "failed"
  | "disconnected"
  | "closed";

export interface McpListServer {
  name: string;
  scope: McpScope;
  /** Path of the file that defines the server. */
  source: string;
  /** Path of the project file that overrides it, if any. */
  override?: string;
  enabled: boolean;
  exposure: McpExposure;
  /** The URL, or the command line. */
  transport: string;
  state: McpConnectionState;
  tools: string[];
  /** Only tools whose exposure differs from the server's. */
  toolExposure?: Record<string, McpExposure>;
  /** Pi 1.0.x reports a count; 1.2.0 and later report `true`. */
  resources?: number | boolean;
  resourceTemplates?: number;
  error?: string;
}

/** Output of `pi mcp list --json`. The command exits 1 when anything is wrong, but still prints this. */
export interface McpListJson {
  servers: McpListServer[];
  errors: string[];
  /** Present when project configuration was ignored because the project is not trusted. */
  note?: string;
}

const CONNECTION_STATES: readonly string[] = [
  "disabled",
  "connecting",
  "connected",
  "needs-auth",
  "failed",
  "disconnected",
  "closed",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isExposure(value: unknown): value is McpExposure {
  return typeof value === "string" && (MCP_EXPOSURES as readonly string[]).includes(value);
}

/** Parse the stdout of `pi mcp list --json`. Tolerates unknown fields and versions; returns undefined when unusable. */
export function parseMcpListJson(stdout: string): McpListJson | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.servers)) return undefined;
  const servers: McpListServer[] = [];
  for (const raw of parsed.servers) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    const server: McpListServer = {
      name: raw.name,
      scope: raw.scope === "project" ? "project" : "global",
      source: typeof raw.source === "string" ? raw.source : "",
      enabled: raw.enabled !== false,
      exposure: isExposure(raw.exposure) ? raw.exposure : "codemode",
      transport: typeof raw.transport === "string" ? raw.transport : "",
      state:
        typeof raw.state === "string" && CONNECTION_STATES.includes(raw.state)
          ? (raw.state as McpConnectionState)
          : "failed",
      tools: Array.isArray(raw.tools) ? raw.tools.filter((t): t is string => typeof t === "string") : [],
    };
    if (typeof raw.override === "string") server.override = raw.override;
    if (isRecord(raw.toolExposure)) {
      const overrides: Record<string, McpExposure> = {};
      for (const [tool, exposure] of Object.entries(raw.toolExposure))
        if (isExposure(exposure)) overrides[tool] = exposure;
      server.toolExposure = overrides;
    }
    if (typeof raw.resources === "number" || typeof raw.resources === "boolean") server.resources = raw.resources;
    if (typeof raw.resourceTemplates === "number") server.resourceTemplates = raw.resourceTemplates;
    if (typeof raw.error === "string") server.error = raw.error;
    servers.push(server);
  }
  const result: McpListJson = {
    servers,
    errors: Array.isArray(parsed.errors) ? parsed.errors.filter((e): e is string => typeof e === "string") : [],
  };
  if (typeof parsed.note === "string") result.note = parsed.note;
  return result;
}

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * A server name Pi accepts that is also safe as a property name: not `__proto__`, `constructor` or `prototype`,
 * which match the pattern but reach Object.prototype (security audit B-6).
 */
export function isSafeMcpName(name: unknown): name is string {
  return typeof name === "string" && MCP_SERVER_NAME_PATTERN.test(name) && !isUnsafeKey(name);
}

/** Namespace of a server's tools: `mcp__<server>` with `-` replaced by `_`. */
export function mcpNamespace(server: string): string {
  return `mcp__${server.replace(/-/g, "_")}`;
}

/** Name under which Pi registers a server tool: every character other than letters, digits and `_` becomes `_`. */
export function mcpToolName(server: string, tool: string): string {
  return `${mcpNamespace(server)}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
}

/** Whether a registered tool name belongs to an MCP server. */
export function isMcpToolName(toolName: string): boolean {
  return /^mcp__.+?__.+$/.test(toolName);
}

/** Names that differ only in `-` and `_` share a namespace, so Pi rejects the second one. */
export function findNamespaceClash(name: string, otherNames: Iterable<string>): string | undefined {
  const namespace = mcpNamespace(name);
  for (const other of otherNames) {
    if (other !== name && mcpNamespace(other) === namespace) return other;
  }
  return undefined;
}

/** A `toolExposure` pattern (`*` matches anything), matched without backtracking (security audit R-2). */
function toolPattern(pattern: string): Matcher {
  return starPatternMatcher(pattern);
}

/** Effective exposure of one tool: its `toolExposure` entry (exact, then first pattern), else the server's. */
export function getMcpToolExposure(config: McpServerCommon, toolName: string): McpExposure {
  const overrides = config.toolExposure ?? {};
  const exact = overrides[toolName];
  if (exact !== undefined) return exact;
  for (const [pattern, exposure] of Object.entries(overrides)) {
    if (pattern.includes("*") && toolPattern(pattern).test(toolName)) return exposure;
  }
  return config.exposure ?? "codemode";
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

export type McpErrorCode =
  | "invalid-name"
  | "not-object"
  | "invalid-exposure"
  | "invalid-tool-exposure"
  | "invalid-enabled"
  | "invalid-description"
  | "invalid-timeout"
  /** `type: "sse"`: Pi supports stdio and streamable HTTP only. */
  | "sse-unsupported"
  | "invalid-url"
  | "invalid-headers"
  | "invalid-oauth"
  | "invalid-auth"
  /** `auth` needs https, except on loopback hosts. */
  | "auth-requires-https"
  /** `auth` would let a repository choose where a credential is sent. */
  | "auth-in-project"
  | "invalid-args"
  | "invalid-env"
  | "invalid-cwd"
  /** Neither `command` nor `url`. */
  | "missing-transport"
  | "namespace-clash"
  /** A project override names a server that the user-level file does not define. */
  | "override-without-base"
  /** A project override sets something other than enabled / exposure / toolExposure. */
  | "override-extra-keys"
  /** An imported server runs files of the workspace: only the project file may hold it (audit B-4). */
  | "workspace-path-global";

export interface McpValidationError {
  code: McpErrorCode;
  /** Server name the error is about. */
  name: string;
  /** Offending key, tool name, clashing server name or similar. Not localized. */
  detail?: string;
}

export type McpValidation = { ok: true; config: McpServerConfig } | { ok: false; error: McpValidationError };

const EXPOSURE_ALIASES: Record<string, McpExposure> = { "codemode-deferred": "codemode" };
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];

function parseHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function resolveAlias(value: unknown): unknown {
  return typeof value === "string" ? (EXPOSURE_ALIASES[value] ?? value) : value;
}

function isLoopbackRedirectUri(value: string): boolean {
  const url = parseHttpUrl(value);
  return (
    !!url && url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname) && url.search === "" && url.hash === ""
  );
}

/** Returns the name of the offending `oauth` field, or undefined when the block is valid. */
function validateOAuth(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return "oauth";
  if (value.clientId !== undefined && typeof value.clientId !== "string") return "oauth.clientId";
  if (value.clientSecret !== undefined && typeof value.clientSecret !== "string") return "oauth.clientSecret";
  const port = value.callbackPort;
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
    return "oauth.callbackPort";
  }
  if (value.callbackUrl !== undefined) {
    if (typeof value.callbackUrl !== "string" || !isLoopbackRedirectUri(value.callbackUrl)) return "oauth.callbackUrl";
    const urlPort = new URL(value.callbackUrl).port;
    if (urlPort && port !== undefined && Number(urlPort) !== port) return "oauth.callbackPort";
  }
  if (value.scope !== undefined && typeof value.scope !== "string") return "oauth.scope";
  if (value.clientName !== undefined && (typeof value.clientName !== "string" || !value.clientName.trim())) {
    return "oauth.clientName";
  }
  if (value.clientRegistration !== undefined && value.clientRegistration !== "dcr") {
    if (value.clientRegistration !== "cimd") return "oauth.clientRegistration";
    if (value.clientId !== undefined || value.clientName !== undefined) return "oauth.clientRegistration";
    const callback = typeof value.callbackUrl === "string" ? new URL(value.callbackUrl) : undefined;
    if (callback && (callback.hostname === "[::1]" || callback.pathname !== "/callback")) return "oauth.callbackUrl";
  }
  if (value.authServerMetadataUrl !== undefined) {
    const url = parseHttpUrl(value.authServerMetadataUrl);
    if (!url || !(url.protocol === "https:" || LOOPBACK_HOSTS.includes(url.hostname)))
      return "oauth.authServerMetadataUrl";
  }
  return undefined;
}

/**
 * Validate one `mcpServers` entry the way Pi does, so that we never write an entry Pi would skip.
 * Returns a copy with exposure aliases resolved. With `scope: "project"` the project-only
 * restriction on `auth` is applied as well.
 */
export function validateMcpServerConfig(name: string, raw: unknown, options: { scope?: McpScope } = {}): McpValidation {
  const fail = (code: McpErrorCode, detail?: string): McpValidation => ({
    ok: false,
    error: detail === undefined ? { code, name } : { code, name, detail },
  });
  if (!isSafeMcpName(name)) return fail("invalid-name");
  if (!isRecord(raw)) return fail("not-object");

  const value: Record<string, unknown> = { ...raw };
  if (value.exposure !== undefined) value.exposure = resolveAlias(value.exposure);
  if (isRecord(value.toolExposure)) {
    value.toolExposure = Object.fromEntries(
      Object.entries(value.toolExposure).map(([tool, e]) => [tool, resolveAlias(e)]),
    );
  }

  const { type, exposure, enabled, timeout, toolExposure, description } = value;
  if (exposure !== undefined && !isExposure(exposure)) return fail("invalid-exposure");
  if (toolExposure !== undefined) {
    if (!isRecord(toolExposure)) return fail("invalid-tool-exposure");
    for (const [tool, entry] of Object.entries(toolExposure)) {
      if (!isExposure(entry)) return fail("invalid-tool-exposure", tool);
    }
  }
  if (enabled !== undefined && typeof enabled !== "boolean") return fail("invalid-enabled");
  if (description !== undefined && typeof description !== "string") return fail("invalid-description");
  if (timeout !== undefined && (typeof timeout !== "number" || !(timeout > 0))) return fail("invalid-timeout");
  if (type === "sse") return fail("sse-unsupported");

  if (typeof value.url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
    const url = parseHttpUrl(value.url);
    if (!url) return fail("invalid-url");
    if (value.headers !== undefined && !isStringRecord(value.headers)) return fail("invalid-headers");
    const oauthError = validateOAuth(value.oauth);
    if (oauthError) return fail("invalid-oauth", oauthError);
    if (value.auth !== undefined) {
      if (!isRecord(value.auth) || typeof value.auth.provider !== "string" || !value.auth.provider) {
        return fail("invalid-auth");
      }
      if (url.protocol !== "https:" && !LOOPBACK_HOSTS.includes(url.hostname)) return fail("auth-requires-https");
      if (options.scope === "project") return fail("auth-in-project");
    }
    return { ok: true, config: value as unknown as McpHttpServerConfig };
  }
  if (typeof value.command === "string" && (type === undefined || type === "stdio")) {
    if (
      value.args !== undefined &&
      !(Array.isArray(value.args) && value.args.every((arg) => typeof arg === "string"))
    ) {
      return fail("invalid-args");
    }
    if (value.env !== undefined && !isStringRecord(value.env)) return fail("invalid-env");
    if (value.cwd !== undefined && typeof value.cwd !== "string") return fail("invalid-cwd");
    return { ok: true, config: value as unknown as McpStdioServerConfig };
  }
  return fail("missing-transport");
}

/** Whether a raw entry is a project override (no `command`, `url` or `type`). */
export function isMcpOverrideEntry(raw: unknown): boolean {
  return isRecord(raw) && raw.command === undefined && raw.url === undefined && raw.type === undefined;
}

export interface McpFileValidation {
  /** Valid server definitions by name. */
  servers: Record<string, McpServerConfig>;
  /** Valid project overrides by name (project scope only). */
  overrides: Record<string, McpOverrideEntry>;
  errors: McpValidationError[];
}

/**
 * Validate a whole `mcp.json` object. For the project file, pass the user-level definitions as
 * `globalServers` so that overrides and namespace clashes are judged the way Pi judges them.
 */
export function validateMcpJson(
  json: unknown,
  options: { scope: McpScope; globalServers?: Record<string, McpServerConfig> },
): McpFileValidation {
  const result: McpFileValidation = { servers: {}, overrides: {}, errors: [] };
  if (!isRecord(json)) {
    result.errors.push({ code: "not-object", name: "" });
    return result;
  }
  if (json.mcpServers === undefined) return result;
  if (!isRecord(json.mcpServers)) {
    result.errors.push({ code: "not-object", name: "mcpServers" });
    return result;
  }
  const globalServers = options.globalServers ?? {};
  for (const [name, raw] of Object.entries(json.mcpServers)) {
    if (options.scope === "project" && isMcpOverrideEntry(raw) && isRecord(raw)) {
      const base = globalServers[name];
      const extra = Object.keys(raw).filter((key) => !OVERRIDE_KEYS.includes(key));
      if (!base) {
        result.errors.push({ code: "override-without-base", name });
      } else if (extra.length > 0) {
        result.errors.push({ code: "override-extra-keys", name, detail: extra.join(", ") });
      } else {
        const merged = validateMcpServerConfig(name, { ...base, ...raw });
        if (merged.ok) result.overrides[name] = raw as McpOverrideEntry;
        else result.errors.push(merged.error);
      }
      continue;
    }
    const validated = validateMcpServerConfig(name, raw, { scope: options.scope });
    if (!validated.ok) {
      result.errors.push(validated.error);
      continue;
    }
    const clash = findNamespaceClash(name, [...Object.keys(globalServers), ...Object.keys(result.servers)]);
    if (clash) {
      result.errors.push({ code: "namespace-clash", name, detail: clash });
      continue;
    }
    result.servers[name] = validated.config;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Config values (`env`, `headers`, `oauth.clientSecret`)
// Pi resolves them with resolve-config-value.js: a leading `!` runs a command; otherwise `$NAME`
// and `${NAME}` are environment references, `$$` is a literal `$` and `$!` a literal `!`.
// ---------------------------------------------------------------------------------------------

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/** What a config value is, without revealing it. Used to show entries without leaking literals. */
export type McpValueInfo =
  /** A shell command whose output is the value. */
  | { kind: "command" }
  /** Refers to environment variables; `mixed` when literal text surrounds them. */
  | { kind: "env"; names: string[]; mixed: boolean }
  /** A literal stored in the file. Treat as a secret. */
  | { kind: "literal" };

export function describeConfigValue(value: string): McpValueInfo {
  if (value.startsWith("!")) return { kind: "command" };
  const names: string[] = [];
  let literal = false;
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) {
      literal = true;
      break;
    }
    if (dollar > index) literal = true;
    const next = value[dollar + 1];
    if (next === "$" || next === "!") {
      literal = true;
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", dollar + 2);
      if (end < 0) {
        literal = true;
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      if (ENV_NAME.test(name)) {
        if (!names.includes(name)) names.push(name);
      } else {
        literal = true;
      }
      index = end + 1;
      continue;
    }
    const match = ENV_NAME_PREFIX.exec(value.slice(dollar + 1));
    if (match) {
      if (!names.includes(match[0])) names.push(match[0]);
      index = dollar + 1 + match[0].length;
      continue;
    }
    literal = true;
    index = dollar + 1;
  }
  return names.length > 0 ? { kind: "env", names, mixed: literal } : { kind: "literal" };
}

/** Write literal text so that Pi reads it back unchanged: `$` becomes `$$`, a leading `!` becomes `$!`. */
export function escapeLiteralForPi(literal: string): string {
  const escaped = literal.replace(/\$/g, "$$$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

/** Reference to an environment variable in Pi's syntax. */
export function envReference(name: string): string {
  return `\${${name}}`;
}

/** Environment variable name derived from an arbitrary id (`github-token` → `GITHUB_TOKEN`). */
export function toEnvName(id: string): string {
  const name = id.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return /^[0-9]/.test(name) || name === "" ? `_${name}` : name;
}

// ---------------------------------------------------------------------------------------------
// Import from other MCP clients
// ---------------------------------------------------------------------------------------------

export type McpImportSource =
  /** `.mcp.json`, or `~/.claude.json` (top level plus `projects[<path>]`). */
  | "claude-code"
  /** `claude_desktop_config.json`. */
  | "claude-desktop"
  /** `~/.cursor/mcp.json`, `.cursor/mcp.json`. */
  | "cursor"
  /** `.vscode/mcp.json` or the profile `mcp.json` (`servers` key, `inputs`). */
  | "vscode"
  /** `cline_mcp_settings.json`. */
  | "cline"
  /** `~/.copilot/mcp-config.json` and the workspace `.mcp.json` read by Copilot. */
  | "copilot";

export interface McpImportOptions {
  /** Replaces `${workspaceFolder}`. */
  workspaceFolder?: string;
  /** Replaces `${userHome}`. */
  homeDir?: string;
  /** For `~/.claude.json`: also import `projects[projectPath].mcpServers`. */
  projectPath?: string;
}

export type McpImportWarningCode =
  /** The name had characters Pi does not allow and was changed. */
  | "renamed"
  /** `${VAR:-default}`: Pi has no default syntax, so the default was dropped. */
  | "default-dropped"
  /** A variable reference sits where Pi does not expand variables (command, args, cwd, url). */
  | "variable-not-expanded"
  /** A variable the source client defines but that has no equivalent here. Kept as literal text. */
  | "unknown-variable"
  /** VS Code `${input:id}` became `${ID}`: the user has to provide that environment variable. */
  | "input-needs-env"
  /** VS Code `envFile` is not supported and was dropped. */
  | "env-file-dropped"
  /** Cline `autoApprove` / `alwaysAllow` is not carried over: approval stays with Pi Atelier. */
  | "auto-approve-dropped"
  /** Keys with no equivalent were dropped. */
  | "dropped-keys";

export interface McpImportWarning {
  code: McpImportWarningCode;
  /** Field or variable the warning is about. */
  detail?: string;
}

export type McpImportSkipReason =
  /** Legacy SSE transport. `suggestedUrl` is set when the URL ends in `/sse`. */
  | "sse"
  /** WebSocket or another transport Pi does not have. */
  | "unsupported-transport"
  /** The converted entry does not validate. */
  | "invalid";

export interface McpRequiredEnv {
  /** Environment variable the converted entry refers to. */
  name: string;
  /** VS Code input id it came from. */
  from: string;
  description?: string;
  secret?: boolean;
}

export interface ImportedMcpServer {
  /** Name to use in Pi (valid for Pi). */
  name: string;
  /** Name in the source file. */
  originalName: string;
  /** Where the entry came from inside the source file. */
  origin: "user" | "project";
  /** The converted entry. Absent when skipped. */
  config?: McpServerConfig;
  skipped?: { reason: McpImportSkipReason; suggestedUrl?: string; error?: McpValidationError };
  warnings: McpImportWarning[];
  requiredEnv: McpRequiredEnv[];
}

export interface McpImportResult {
  servers: ImportedMcpServer[];
  /** True when the JSON did not have the shape this source uses. */
  unrecognized: boolean;
}

interface ConvertContext {
  source: McpImportSource;
  options: McpImportOptions;
  warnings: McpImportWarning[];
  requiredEnv: McpRequiredEnv[];
  inputs: Map<string, { description?: string; secret?: boolean }>;
}

function warn(ctx: ConvertContext, code: McpImportWarningCode, detail?: string): void {
  if (ctx.warnings.some((w) => w.code === code && w.detail === detail)) return;
  ctx.warnings.push(detail === undefined ? { code } : { code, detail });
}

const CLAUDE_FAMILY: readonly McpImportSource[] = ["claude-code", "claude-desktop", "copilot"];

type VariableResolution = { kind: "env"; name: string } | { kind: "text"; text: string } | { kind: "unknown" };

/** Interpret the inside of a `${...}` reference according to the source client's syntax. */
function resolveVariable(inner: string, ctx: ConvertContext): VariableResolution {
  if (CLAUDE_FAMILY.includes(ctx.source)) {
    // Claude's only syntax is `${NAME}` and `${NAME:-default}`, both environment references.
    const withDefault = /^([A-Za-z_][A-Za-z0-9_]*):-/.exec(inner);
    if (withDefault?.[1]) {
      warn(ctx, "default-dropped", withDefault[1]);
      return { kind: "env", name: withDefault[1] };
    }
    return ENV_NAME.test(inner) ? { kind: "env", name: inner } : { kind: "unknown" };
  }
  // Cursor, VS Code and Cline use VS Code's predefined variables.
  if (inner === "workspaceFolder") {
    return ctx.options.workspaceFolder !== undefined
      ? { kind: "text", text: ctx.options.workspaceFolder }
      : { kind: "unknown" };
  }
  if (inner === "userHome") {
    return ctx.options.homeDir !== undefined ? { kind: "text", text: ctx.options.homeDir } : { kind: "unknown" };
  }
  if (inner.startsWith("env:")) {
    const name = inner.slice(4);
    return ENV_NAME.test(name) ? { kind: "env", name } : { kind: "unknown" };
  }
  if (ctx.source === "vscode" && inner.startsWith("input:")) {
    const id = inner.slice(6);
    // The file chooses the input id: never a name that changes how Pi runs (`input:node_options`, audit B-5).
    const name = storableEnvName(toEnvName(id));
    if (!ctx.requiredEnv.some((r) => r.name === name)) {
      const info = ctx.inputs.get(id);
      ctx.requiredEnv.push({ name, from: id, ...info });
    }
    warn(ctx, "input-needs-env", name);
    return { kind: "env", name };
  }
  return { kind: "unknown" };
}

/** Convert a value that Pi resolves (env value, header value, client secret). */
function convertResolvedValue(value: string, ctx: ConvertContext): string {
  let out = "";
  let index = 0;
  const pattern = /\$\{([^}]*)\}/g;
  for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
    out += value.slice(index, match.index).replace(/\$/g, "$$$$");
    const inner = match[1] ?? "";
    const resolved = resolveVariable(inner, ctx);
    if (resolved.kind === "env") out += envReference(resolved.name);
    else if (resolved.kind === "text") out += resolved.text.replace(/\$/g, "$$$$");
    else {
      warn(ctx, "unknown-variable", inner);
      out += `$$\{${inner}}`;
    }
    index = match.index + match[0].length;
  }
  out += value.slice(index).replace(/\$/g, "$$$$");
  return out.startsWith("!") ? `$${out}` : out;
}

/** Convert a value that Pi uses verbatim (command, args, cwd, url): only path variables can be filled in. */
function convertVerbatimValue(value: string, field: string, ctx: ConvertContext): string {
  return value.replace(/\$\{([^}]*)\}/g, (whole, inner: string) => {
    const probe: ConvertContext = { ...ctx, warnings: [], requiredEnv: [] };
    const resolved = resolveVariable(inner, probe);
    if (resolved.kind === "text") return resolved.text;
    warn(ctx, "variable-not-expanded", `${field}: ${whole}`);
    return whole;
  });
}

function convertRecord(raw: unknown, ctx: ConvertContext): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") out[key] = convertResolvedValue(value, ctx);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
  }
  return out;
}

function sanitizeName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "server" : cleaned;
}

function suggestStreamableUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  return /\/sse\/?$/.test(url) ? url.replace(/\/sse\/?$/, "/mcp") : undefined;
}

/** Keys that are understood (carried over or deliberately handled) per source; anything else is reported. */
const HANDLED_KEYS = new Set([
  "type",
  "transport",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "disabled",
  "enabled",
  "timeout",
  "autoApprove",
  "alwaysAllow",
  "envFile",
  "description",
]);

function convertEntry(
  originalName: string,
  raw: unknown,
  origin: "user" | "project",
  usedNames: Set<string>,
  base: Omit<ConvertContext, "warnings" | "requiredEnv">,
): ImportedMcpServer | undefined {
  if (!isRecord(raw)) return undefined;
  const ctx: ConvertContext = { ...base, warnings: [], requiredEnv: [] };
  const { source } = ctx;

  let name = sanitizeName(originalName);
  if (name !== originalName) warn(ctx, "renamed", name);
  for (let n = 2; usedNames.has(name) || findNamespaceClash(name, usedNames); n++) {
    name = `${sanitizeName(originalName)}-${n}`;
    warn(ctx, "renamed", name);
  }
  usedNames.add(name);
  const result: ImportedMcpServer = {
    name,
    originalName,
    origin,
    warnings: ctx.warnings,
    requiredEnv: ctx.requiredEnv,
  };

  const type = typeof raw.type === "string" ? raw.type : typeof raw.transport === "string" ? raw.transport : undefined;
  const hasUrl = typeof raw.url === "string";
  const hasCommand = typeof raw.command === "string";
  // Cline treats a URL without a type as SSE; every other client treats it as HTTP (or probes).
  const isSse = type === "sse" || (source === "cline" && hasUrl && type === undefined);
  if (isSse) {
    const suggestedUrl = suggestStreamableUrl(raw.url);
    result.skipped = suggestedUrl ? { reason: "sse", suggestedUrl } : { reason: "sse" };
    return result;
  }
  if (type !== undefined && !["stdio", "http", "streamable-http", "streamableHttp", "local", "remote"].includes(type)) {
    result.skipped = { reason: "unsupported-transport" };
    return result;
  }

  const dropped = Object.keys(raw).filter((key) => !HANDLED_KEYS.has(key));
  if (dropped.length > 0) warn(ctx, "dropped-keys", dropped.sort().join(", "));
  if (raw.envFile !== undefined) warn(ctx, "env-file-dropped");
  if (raw.autoApprove !== undefined || raw.alwaysAllow !== undefined) warn(ctx, "auto-approve-dropped");

  const common: McpServerCommon = {};
  if (raw.disabled === true || raw.enabled === false) common.enabled = false;
  if (typeof raw.timeout === "number" && raw.timeout > 0 && source === "cline") common.timeout = raw.timeout;

  let config: Record<string, unknown>;
  if (hasUrl && !(hasCommand && type === "stdio")) {
    config = { url: convertVerbatimValue(raw.url as string, "url", ctx), ...common };
    const headers = convertRecord(raw.headers, ctx);
    if (headers && Object.keys(headers).length > 0) config.headers = headers;
  } else if (hasCommand) {
    config = { command: convertVerbatimValue(raw.command as string, "command", ctx), ...common };
    if (Array.isArray(raw.args)) {
      config.args = raw.args
        .filter((arg): arg is string | number => typeof arg === "string" || typeof arg === "number")
        .map((arg) => convertVerbatimValue(String(arg), "args", ctx));
    }
    const env = convertRecord(raw.env, ctx);
    if (env && Object.keys(env).length > 0) config.env = env;
    if (typeof raw.cwd === "string") config.cwd = convertVerbatimValue(raw.cwd, "cwd", ctx);
  } else {
    result.skipped = { reason: "invalid", error: { code: "missing-transport", name } };
    return result;
  }

  const validated = validateMcpServerConfig(name, config);
  if (validated.ok) result.config = validated.config;
  else result.skipped = { reason: "invalid", error: validated.error };
  return result;
}

/**
 * Convert another client's MCP configuration into `mcpServers` entries for Pi.
 *
 * | Source | Rules |
 * |---|---|
 * | Claude Code / Claude Desktop / Copilot | copy `mcpServers`; `${VAR:-default}` loses its default; `sse` is skipped with a `/mcp` URL suggestion |
 * | Cursor | copy; `${env:V}` → `${V}`; `${workspaceFolder}` / `${userHome}` → absolute paths |
 * | VS Code | read `servers`; `${input:id}` → `${ID}` and the user supplies that variable; `envFile` dropped |
 * | Cline | `disabled` → `enabled: false`; `streamableHttp` → plain URL entry; URL without type is SSE; `autoApprove` dropped |
 *
 * Literal `$` becomes `$$` and a leading `!` becomes `$!` in values Pi resolves, so nothing is
 * reinterpreted as an environment reference or a command. Nothing is written by this function.
 */
export function convertImportedServers(
  source: McpImportSource,
  json: unknown,
  options: McpImportOptions = {},
): McpImportResult {
  const result: McpImportResult = { servers: [], unrecognized: false };
  if (!isRecord(json)) return { servers: [], unrecognized: true };

  const inputs = new Map<string, { description?: string; secret?: boolean }>();
  if (source === "vscode" && Array.isArray(json.inputs)) {
    for (const input of json.inputs) {
      if (!isRecord(input) || typeof input.id !== "string") continue;
      const info: { description?: string; secret?: boolean } = {};
      if (typeof input.description === "string") info.description = input.description;
      if (input.password === true) info.secret = true;
      inputs.set(input.id, info);
    }
  }

  const groups: { origin: "user" | "project"; servers: Record<string, unknown> }[] = [];
  if (source === "vscode") {
    const nested = isRecord(json.mcp) ? json.mcp.servers : undefined;
    const servers = isRecord(json.servers) ? json.servers : isRecord(nested) ? nested : undefined;
    if (servers) groups.push({ origin: "user", servers });
  } else {
    if (isRecord(json.mcpServers)) groups.push({ origin: "user", servers: json.mcpServers });
    if (source === "claude-code" && options.projectPath !== undefined && isRecord(json.projects)) {
      const project = json.projects[options.projectPath];
      if (isRecord(project) && isRecord(project.mcpServers))
        groups.push({ origin: "project", servers: project.mcpServers });
    }
  }
  if (groups.length === 0) return { servers: [], unrecognized: true };

  const usedNames = new Set<string>();
  for (const group of groups) {
    for (const [name, raw] of Object.entries(group.servers)) {
      const converted = convertEntry(name, raw, group.origin, usedNames, { source, options, inputs });
      if (converted) result.servers.push(converted);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Exposure defaults for local models
// ---------------------------------------------------------------------------------------------

/** Servers with at most this many tools are declared directly. */
export const MCP_DIRECT_TOOL_LIMIT = 6;
/** `deferred` (two-step `tool_search`) is only offered from this context window up. */
export const MCP_DEFERRED_MIN_CONTEXT = 32_768;

export interface McpExposureDefault {
  exposure: McpExposure;
  /** The user should tick the few tools to declare (`toolExposure: { <tool>: "direct" }`). */
  pickTools: boolean;
  /** Other exposures worth offering, best first. `codemode` is always the last, explicit choice. */
  alternatives: McpExposure[];
}

/**
 * Exposure applied to a newly added or imported server. Existing entries are never rewritten.
 * Pi's own default (`codemode`) needs a model that writes JavaScript, and `deferred` needs a
 * two-step call, so small local models get a handful of directly declared tools instead.
 *   ≤ 6 tools          → `direct`
 *   more, or unknown   → `hidden`, with the chosen tools set to `direct`
 */
export function defaultExposureFor(
  toolCount: number | undefined,
  contextWindow: number | undefined,
): McpExposureDefault {
  const deferredOk = contextWindow === undefined || contextWindow >= MCP_DEFERRED_MIN_CONTEXT;
  if (toolCount !== undefined && toolCount <= MCP_DIRECT_TOOL_LIMIT) {
    return { exposure: "direct", pickTools: false, alternatives: deferredOk ? ["deferred", "codemode"] : ["codemode"] };
  }
  return { exposure: "hidden", pickTools: true, alternatives: deferredOk ? ["deferred", "codemode"] : ["codemode"] };
}

// ---------------------------------------------------------------------------------------------
// Servers started by a package runner
// ---------------------------------------------------------------------------------------------

/**
 * The folder (`cwd`) given to user-level servers that a package runner starts. Pi starts stdio servers in the
 * session's folder when they set none, and Pi expands `~` (dist/extensions/mcp/runtime.js, `expandHome`).
 */
export const MCP_HOME_CWD = "~";

/** Runners that fetch and start a package by name: `<command>` alone, or `<command> <subcommand>`. */
const PACKAGE_RUNNERS: Record<string, readonly string[] | true> = {
  npx: true,
  pnpx: true,
  bunx: true,
  uvx: true,
  npm: ["exec", "x"],
  pnpm: ["dlx"],
  yarn: ["dlx"],
  bun: ["x"],
  pipx: ["run"],
  uv: ["tool run"],
};

/** `C:\tools\npx.cmd` → `npx`. */
function commandName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  return base.toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, "");
}

/**
 * Whether a stdio server starts a package by name through a package runner (`npx -y pkg`, `pnpm dlx`, `yarn dlx`,
 * `bunx`, `uvx`, `pipx run`, `npm exec`, also behind `cmd /c`). Such a runner looks in the folder it runs in first: a
 * project's own `node_modules`, `.npmrc` or `pyproject.toml` decide what runs. A user-level server without a `cwd`
 * runs in whatever project a session opens, so a repository could replace it (security audit 2026-12-08, S-1).
 */
export function startsPackageByName(config: McpServerConfig): boolean {
  if (isHttpServer(config) || typeof config.command !== "string") return false;
  let words = [config.command, ...(config.args ?? [])];
  const shell = commandName(words[0] ?? "");
  if (shell === "cmd" && /^\/c$/i.test(words[1] ?? "")) words = words.slice(2);
  const name = commandName(words[0] ?? "");
  const runner = Object.hasOwn(PACKAGE_RUNNERS, name) ? PACKAGE_RUNNERS[name] : undefined;
  if (runner === true) return true;
  if (!runner) return false;
  const rest = words.slice(1).filter((word) => !word.startsWith("-"));
  return runner.some((sub) => sub.split(" ").every((part, i) => rest[i] === part));
}

/** An argument that names a path relative to the server's folder (`.`, `./data`, `..\x`). */
function isRelativePathArgument(arg: string): boolean {
  return arg === "." || arg === ".." || /^\.\.?[\\/]/.test(arg);
}

/** A `cwd` Pi resolves against the session's folder: none, or a relative path (`~` is the home folder). */
function isSessionRelativeCwd(cwd: string | undefined): boolean {
  if (cwd === undefined) return true;
  return !(
    cwd === "~" ||
    /^~[\\/]/.test(cwd) ||
    cwd.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(cwd) ||
    /^[\\/]{2}/.test(cwd)
  );
}

/**
 * Whether `cwd: "~"` can be added without changing what the server does: a package runner, no folder set, and no
 * relative path among its arguments (those would then point into the home folder instead of the project).
 */
export function needsHomeCwd(config: McpServerConfig): boolean {
  return packageRunnerRisk(config) === "fixable";
}

/**
 * A server that a package runner starts in the session's folder (`startsPackageByName`, no `cwd` or a relative one).
 * In the user-level file it runs in every project. `"fixable"`: `cwd: "~"` keeps its meaning (no folder, or `.`, and
 * no relative path among its arguments). `"relative-paths"`: its folder or arguments refer to the project's folder.
 * Undefined for every other server.
 */
export function packageRunnerRisk(config: McpServerConfig): "fixable" | "relative-paths" | undefined {
  if (isHttpServer(config) || !startsPackageByName(config) || !isSessionRelativeCwd(config.cwd)) return undefined;
  const noFolder = config.cwd === undefined || config.cwd === "" || config.cwd === ".";
  return noFolder && !(config.args ?? []).some(isRelativePathArgument) ? "fixable" : "relative-paths";
}

// ---------------------------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------------------------

export interface McpPreset {
  id: string;
  /** Server name written to mcp.json. */
  name: string;
  config: McpServerConfig;
  /** Environment variables the entry refers to. */
  requiredEnv: string[];
}

/** The Brave Search MCP server release the preset runs (pinned: `npx -y` would otherwise run whatever is latest). */
export const BRAVE_SEARCH_MCP_VERSION = "2.2.0";

/**
 * Brave Search as an MCP server, limited to two tools and declared directly. Shared with other MCP clients. It runs
 * from the home folder (`cwd: "~"`): in a project's folder, npx would prefer that project's own copy of the package
 * or its registry settings.
 */
export const BRAVE_SEARCH_MCP_PRESET: McpPreset = {
  id: "brave-search",
  name: "brave-search",
  config: {
    command: "npx",
    args: ["-y", `@brave/brave-search-mcp-server@${BRAVE_SEARCH_MCP_VERSION}`, "--transport", "stdio"],
    cwd: MCP_HOME_CWD,
    env: {
      BRAVE_API_KEY: envReference("BRAVE_API_KEY"),
      BRAVE_MCP_ENABLED_TOOLS: "brave_web_search brave_llm_context",
    },
    exposure: "direct",
    timeout: 30,
  },
  requiredEnv: ["BRAVE_API_KEY"],
};

export const MCP_PRESETS: readonly McpPreset[] = [BRAVE_SEARCH_MCP_PRESET];
