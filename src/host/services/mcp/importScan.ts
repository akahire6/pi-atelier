// Finds MCP configuration of other clients and converts it with `convertImportedServers` (services.md §6.5).
// Read only, and only when the user asks for an import: these are other tools' files. Nothing is written
// here; the chosen servers become a proposal.
//
// Not covered: Codex `~/.codex/config.toml` (TOML, and `McpImportSource` has no `codex` value; see the
// report), Windsurf, Zed and other clients.

import fs from "node:fs";
import path from "node:path";
import {
  convertImportedServers,
  describeConfigValue,
  type ImportedMcpServer,
  type McpImportOptions,
  type McpImportSource,
  type McpServerConfig,
} from "@shared/mcp";
import type { McpImportCandidate } from "@shared/protocol/settings";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";

export interface ImportScanEnv {
  homeDir: string;
  workspaceFolder?: string;
  platform: NodeJS.Platform;
  /** `%APPDATA%` on Windows. */
  appData?: string;
  /** VS Code's `User` folder (where `settings.json` and `mcp.json` live). Derived from the platform when absent. */
  vscodeUserDir?: string;
}

export interface ImportLocation {
  source: McpImportSource;
  path: string;
  options: McpImportOptions;
}

/** Cline's extension id (its settings live in VS Code's global storage). */
const CLINE_STORAGE = "saoudrizwan.claude-dev";

function appSupportDir(env: ImportScanEnv): string {
  if (env.platform === "darwin") return path.join(env.homeDir, "Library", "Application Support");
  if (env.platform === "win32") return env.appData ?? path.join(env.homeDir, "AppData", "Roaming");
  return path.join(env.homeDir, ".config");
}

export function defaultVscodeUserDir(env: ImportScanEnv): string {
  return env.vscodeUserDir ?? path.join(appSupportDir(env), "Code", "User");
}

/** Every place we look, in the order shown to the user. */
export function importLocations(env: ImportScanEnv): ImportLocation[] {
  const home = env.homeDir;
  const ws = env.workspaceFolder;
  const vars: McpImportOptions = { homeDir: home, ...(ws ? { workspaceFolder: ws } : {}) };
  const userDir = defaultVscodeUserDir(env);
  const out: ImportLocation[] = [
    { source: "claude-code", path: path.join(home, ".claude.json"), options: ws ? { projectPath: ws } : {} },
  ];
  if (ws) out.push({ source: "claude-code", path: path.join(ws, ".mcp.json"), options: {} });
  out.push({
    source: "claude-desktop",
    path: path.join(appSupportDir(env), "Claude", "claude_desktop_config.json"),
    options: {},
  });
  out.push({ source: "cursor", path: path.join(home, ".cursor", "mcp.json"), options: vars });
  if (ws) out.push({ source: "cursor", path: path.join(ws, ".cursor", "mcp.json"), options: vars });
  if (ws) out.push({ source: "vscode", path: path.join(ws, ".vscode", "mcp.json"), options: vars });
  out.push({ source: "vscode", path: path.join(userDir, "mcp.json"), options: vars });
  out.push({ source: "vscode", path: path.join(userDir, "settings.json"), options: vars });
  out.push({ source: "copilot", path: path.join(home, ".copilot", "mcp-config.json"), options: {} });
  out.push({
    source: "cline",
    path: path.join(userDir, "globalStorage", CLINE_STORAGE, "settings", "cline_mcp_settings.json"),
    options: vars,
  });
  return out;
}

/** Lenient JSON reading: these files may have comments (VS Code) or trailing commas. */
export function parseLenientJson(text: string): unknown {
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length > 0 ? undefined : value;
}

/** A candidate plus what the host needs to convert it again (never sent to the webview). */
export interface ScannedCandidate extends McpImportCandidate {
  location: ImportLocation;
  /** The parsed source file, kept for re-conversion with URL overrides. */
  json: unknown;
}

export function candidateId(location: ImportLocation): string {
  return `${location.source}:${location.path}`;
}

/** Reads one location; undefined when the file is missing, unreadable or has no servers. */
export function scanLocation(
  location: ImportLocation,
  read: (file: string) => string | undefined,
): ScannedCandidate | undefined {
  const text = read(location.path);
  if (text === undefined) return undefined;
  const json = parseLenientJson(text);
  if (json === undefined) return undefined;
  const result = convertImportedServers(location.source, json, location.options);
  if (result.unrecognized || result.servers.length === 0) return undefined;
  return {
    id: candidateId(location),
    source: location.source,
    path: location.path,
    servers: result.servers,
    location,
    json,
  };
}

export function readIfFile(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    // Larger than any sane MCP config; `~/.claude.json` can be a few MB with history.
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return undefined;
    return fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    return undefined;
  }
}

/** Scans every known location. */
export function scanImportCandidates(
  env: ImportScanEnv,
  read: (file: string) => string | undefined = readIfFile,
): ScannedCandidate[] {
  const out: ScannedCandidate[] = [];
  for (const location of importLocations(env)) {
    const candidate = scanLocation(location, read);
    if (candidate) out.push(candidate);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// What the settings webview may see of another app's entries
// ---------------------------------------------------------------------------------------------------------

/** Replaces a value that must not leave the host. */
export const REDACTED_VALUE = "<redacted>";

/** Flags whose value is a credential (`--api-key x`, `--token=x`). */
const SECRET_FLAG = /^--?[\w.-]*(token|key|secret|password|passwd|pat|auth|credential|bearer)[\w.-]*$/i;
/** Well-known credential shapes. */
const SECRET_SHAPE =
  /^(bearer\s|basic\s)|^(sk|pk|rk)-|^(ghp|gho|ghu|ghs|ghr)_|^github_pat_|^glpat-|^xox[abpors]-|^AKIA|^AIza|^ya29\.|^eyJ[\w-]+\.[\w-]+\./i;

function looksSecret(value: string): boolean {
  return SECRET_SHAPE.test(value.trim());
}

/** A pure `${VAR}` / `$VAR` reference stays (it names a variable, not a value); anything else is redacted. */
function redactConfigValue(value: unknown): unknown {
  if (typeof value !== "string") return REDACTED_VALUE;
  const info = describeConfigValue(value);
  return info.kind === "env" && !info.mixed ? value : REDACTED_VALUE;
}

function redactMap(map: unknown): unknown {
  if (!isRecord(map)) return map;
  return Object.fromEntries(Object.entries(map).map(([key, value]) => [key, redactConfigValue(value)]));
}

/** Credentials and query values out of a URL. */
export function redactUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return looksSecret(value) ? REDACTED_VALUE : value;
  }
  if (url.username) url.username = "redacted";
  if (url.password) url.password = "redacted";
  for (const key of new Set(url.searchParams.keys())) url.searchParams.set(key, "redacted");
  return url.href;
}

function redactArgs(args: unknown): unknown {
  if (!Array.isArray(args)) return args;
  const out: unknown[] = [];
  let afterSecretFlag = false;
  for (const arg of args) {
    if (typeof arg !== "string") {
      out.push(arg);
      afterSecretFlag = false;
      continue;
    }
    const eq = arg.indexOf("=");
    if (afterSecretFlag && !arg.startsWith("-")) out.push(REDACTED_VALUE);
    else if (eq > 0 && SECRET_FLAG.test(arg.slice(0, eq))) out.push(`${arg.slice(0, eq)}=${REDACTED_VALUE}`);
    else if (looksSecret(arg)) out.push(REDACTED_VALUE);
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) out.push(redactUrl(arg));
    else out.push(arg);
    afterSecretFlag = eq < 0 && SECRET_FLAG.test(arg);
  }
  return out;
}

/**
 * An imported entry as the settings webview gets it. The webview only lists names, warnings and required variables,
 * and an import is converted again on the host from the source file, so nothing here is needed there: `env` and
 * header values (other than plain variable references), an OAuth client secret, URL credentials and query values,
 * and arguments that look like credentials are redacted. Other apps' files often hold literal tokens.
 */
export function redactImportedServer(server: ImportedMcpServer): ImportedMcpServer {
  const out: ImportedMcpServer = { ...server };
  if (server.skipped?.suggestedUrl)
    out.skipped = { ...server.skipped, suggestedUrl: redactUrl(server.skipped.suggestedUrl) };
  if (!server.config) return out;
  const config = { ...(server.config as unknown as Record<string, unknown>) };
  if ("env" in config) config.env = redactMap(config.env);
  if ("headers" in config) config.headers = redactMap(config.headers);
  if ("args" in config) config.args = redactArgs(config.args);
  if (typeof config.url === "string") config.url = redactUrl(config.url);
  if (isRecord(config.oauth) && "clientSecret" in config.oauth) {
    config.oauth = { ...config.oauth, clientSecret: REDACTED_VALUE };
  }
  out.config = config as unknown as McpServerConfig;
  return out;
}

/** The candidate as sent to the settings webview: no source JSON, and secrets redacted (`redactImportedServer`). */
export function toCandidateVM(candidate: ScannedCandidate): McpImportCandidate {
  return {
    id: candidate.id,
    source: candidate.source,
    path: candidate.path,
    servers: candidate.servers.map(redactImportedServer),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts a candidate again with streamable-HTTP URLs for servers that were skipped as SSE (the user accepted
 * the suggested `/mcp` URL or typed one). Keys of `urlOverrides` are original server names.
 */
export function reconvertWithUrlOverrides(
  candidate: ScannedCandidate,
  urlOverrides: Record<string, string>,
): ImportedMcpServer[] {
  if (Object.keys(urlOverrides).length === 0) return candidate.servers;
  const json = structuredClone(candidate.json);
  if (!isRecord(json)) return candidate.servers;
  const groups: Record<string, unknown>[] = [];
  const push = (value: unknown) => {
    if (isRecord(value)) groups.push(value);
  };
  push(json.mcpServers);
  push(json.servers);
  if (isRecord(json.mcp)) push(json.mcp.servers);
  const projectPath = candidate.location.options.projectPath;
  if (projectPath !== undefined && isRecord(json.projects)) {
    const project = json.projects[projectPath];
    if (isRecord(project)) push(project.mcpServers);
  }
  for (const group of groups) {
    for (const [name, url] of Object.entries(urlOverrides)) {
      const entry = group[name];
      if (!isRecord(entry)) continue;
      group[name] = { ...entry, url, type: "http" };
    }
  }
  return convertImportedServers(candidate.source, json, candidate.location.options).servers;
}

/** A configured server that runs the same thing (same URL, or same command and arguments). */
/** Every string in a JSON value (keys excluded), depth-first. */
function* stringValues(value: unknown, depth = 0): Generator<string> {
  if (typeof value === "string") yield value;
  else if (depth < 16 && Array.isArray(value)) for (const item of value) yield* stringValues(item, depth + 1);
  else if (depth < 16 && typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) yield* stringValues(item, depth + 1);
  }
}

/**
 * Whether any value of a server entry names `folder` or something inside it (`C:\repo\tools\x`, `C:/repo`,
 * `file:///c:/repo/x`, `--root=/repo`). Separators are unified, and case is ignored on Windows and macOS. A JSON
 * text search missed Windows paths, whose backslashes JSON escapes (audit B-4 follow-up). A false match only refuses
 * the import into the user-level file.
 */
export function mentionsFolder(config: McpServerConfig, folder: string, platform: NodeJS.Platform): boolean {
  const caseless = platform === "win32" || platform === "darwin";
  const normalize = (text: string) => {
    const unified = text.replace(/\\/g, "/");
    return caseless ? unified.toLowerCase() : unified;
  };
  const target = normalize(folder).replace(/\/+$/, "");
  if (target === "") return false;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  for (const value of stringValues(config)) {
    // As written, and resolved when it is a path (`/work/x/../repo`).
    const forms = pathApi.isAbsolute(value) ? [value, pathApi.normalize(value)] : [value];
    for (const form of forms) {
      const text = normalize(form);
      for (let at = text.indexOf(target); at >= 0; at = text.indexOf(target, at + 1)) {
        const next = text[at + target.length];
        // The folder itself or something in it, not a sibling that only starts the same (`/repo2`).
        if (next === undefined || next === "/" || !/[\w.-]/.test(next)) return true;
      }
    }
  }
  return false;
}

export function findEquivalentServer(
  config: McpServerConfig,
  existing: { name: string; config: McpServerConfig }[],
): string | undefined {
  const key = (c: McpServerConfig): string => {
    const record = c as unknown as Record<string, unknown>;
    if (typeof record.url === "string") return `url:${record.url.replace(/\/+$/, "")}`;
    const args = Array.isArray(record.args) ? record.args.join("\u0000") : "";
    return `cmd:${String(record.command)}\u0000${args}`;
  };
  const wanted = key(config);
  return existing.find((server) => key(server.config) === wanted)?.name;
}
