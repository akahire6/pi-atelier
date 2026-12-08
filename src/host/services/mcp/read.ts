// Reads the user-level `mcp.json` and the project `.pi/mcp.json` and merges them the way Pi does
// (node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/config.js, `loadMcpConfig`):
//   - user entries first, in file order;
//   - in a trusted project, a full project entry replaces the user entry of the same name (keeping its
//     position), new names are appended, and an override entry (no command / url / type) only changes
//     `enabled`, `exposure` and `toolExposure` of the user entry;
//   - an untrusted (or undecided) project is ignored entirely.
// Parsing is instant and connects to nothing. Pure apart from the injected reader.

import {
  type McpOverrideEntry,
  type McpScope,
  type McpServerConfig,
  type McpValidationError,
  validateMcpJson,
  validateMcpServerConfig,
} from "@shared/mcp";
import type { ConfigFileKind } from "@shared/proposals";
import type { FileSnapshot } from "./ports";
import type { ProjectTrust } from "./trust";

export type McpFileKind = Extract<ConfigFileKind, "mcp.json" | "project-mcp.json">;

export interface McpFileView {
  kind: McpFileKind;
  snapshot: FileSnapshot;
  /** The parsed top-level object; undefined when missing or unreadable. */
  json?: Record<string, unknown>;
  /** Set when the file exists but is not a JSON object with an `mcpServers` object. Edits are refused. */
  parseError?: string;
  /** The file exists but could not be read (not a regular file, too large, no access); `parseError` says why. */
  unreadable?: true;
}

export interface McpServerEntry {
  name: string;
  scope: McpScope;
  /** File that defines the server. */
  source: string;
  /** The entry as written in the defining file. */
  raw: Record<string, unknown>;
  /** Effective configuration, with a project override applied. */
  config: McpServerConfig;
  /** Project file whose override entry adjusts this user-level server. */
  overriddenBy?: string;
  override?: McpOverrideEntry;
  /** A full project entry that replaced a user-level entry of the same name. */
  replaces?: string;
}

export interface McpConfigView {
  user: McpFileView;
  /** Absent when no workspace folder is open. */
  project?: McpFileView;
  projectTrust: ProjectTrust;
  /** The project file exists but Pi does not read it (project not trusted). */
  projectIgnored: boolean;
  /** Server names in the ignored project file. */
  ignoredProjectServers: string[];
  /** Effective servers in Pi's order. */
  servers: McpServerEntry[];
  /** Problems Pi would report (and skip). */
  errors: McpValidationError[];
  /** `autoEnableCodemode`, project value over the user value. */
  autoEnableCodemode?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a strict-JSON `mcp.json` (Pi uses `JSON.parse`: no comments, no trailing commas). */
export function parseMcpFile(kind: McpFileKind, snapshot: FileSnapshot): McpFileView {
  const view: McpFileView = { kind, snapshot };
  if (!snapshot.exists) return view;
  if (snapshot.text.trim() === "") {
    // Pi fails on an empty file; we can still write one from scratch.
    view.parseError = "empty file";
    return view;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot.text);
  } catch (error) {
    view.parseError = error instanceof Error ? error.message : String(error);
    return view;
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    view.parseError = 'expected an object with an "mcpServers" object';
    return view;
  }
  view.json = parsed;
  return view;
}

/** A file that exists but could not be read: shown with the reason, never edited or used. */
export function unreadableMcpFile(kind: McpFileKind, path: string, reason: string): McpFileView {
  return { kind, snapshot: { path, exists: true, text: "", hash: null }, parseError: reason, unreadable: true };
}

/** The raw `mcpServers` object of a parsed file ({} when absent). */
export function rawServers(file: McpFileView | undefined): Record<string, unknown> {
  const servers = file?.json?.mcpServers;
  return isRecord(servers) ? servers : {};
}

export function buildConfigView(
  user: McpFileView,
  project: McpFileView | undefined,
  projectTrust: ProjectTrust,
): McpConfigView {
  const errors: McpValidationError[] = [];
  const order: string[] = [];
  const entries = new Map<string, McpServerEntry>();
  let autoEnableCodemode: boolean | undefined;

  const userRaw = rawServers(user);
  const userValidation = validateMcpJson(user.json ?? {}, { scope: "global" });
  errors.push(...userValidation.errors);
  if (typeof user.json?.autoEnableCodemode === "boolean") autoEnableCodemode = user.json.autoEnableCodemode;
  for (const [name, config] of Object.entries(userValidation.servers)) {
    order.push(name);
    entries.set(name, {
      name,
      scope: "global",
      source: user.snapshot.path,
      raw: userRaw[name] as Record<string, unknown>,
      config,
    });
  }

  const trusted = projectTrust === true;
  const projectExists = project?.snapshot.exists === true;
  const ignoredProjectServers = !trusted && project ? Object.keys(rawServers(project)) : [];
  if (trusted && project?.json) {
    const projectRaw = rawServers(project);
    const validation = validateMcpJson(project.json, { scope: "project", globalServers: userValidation.servers });
    errors.push(...validation.errors);
    if (typeof project.json.autoEnableCodemode === "boolean") autoEnableCodemode = project.json.autoEnableCodemode;
    // Walk the file in order so that new names are appended in Pi's order.
    for (const name of Object.keys(projectRaw)) {
      const override = validation.overrides[name];
      const base = entries.get(name);
      if (override && base) {
        const merged = validateMcpServerConfig(name, { ...base.config, ...override });
        if (!merged.ok) continue;
        entries.set(name, { ...base, config: merged.config, override, overriddenBy: project.snapshot.path });
        continue;
      }
      const config = validation.servers[name];
      if (!config) continue;
      if (!entries.has(name)) order.push(name);
      const entry: McpServerEntry = {
        name,
        scope: "project",
        source: project.snapshot.path,
        raw: projectRaw[name] as Record<string, unknown>,
        config,
      };
      if (base) entry.replaces = base.source;
      entries.set(name, entry);
    }
  }

  const servers = order.map((name) => entries.get(name)).filter((e): e is McpServerEntry => e !== undefined);
  const view: McpConfigView = {
    user,
    projectTrust,
    projectIgnored: projectExists && !trusted,
    ignoredProjectServers,
    servers,
    errors,
  };
  if (project) view.project = project;
  if (autoEnableCodemode !== undefined) view.autoEnableCodemode = autoEnableCodemode;
  return view;
}
