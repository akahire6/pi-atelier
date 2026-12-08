// Computes `ConfigProposal`s for `mcp.json` / `.pi/mcp.json`: add, update, remove, enable / disable,
// exposure and per-tool exposure, presets and imports. Pure: the text edit primitive is injected (the
// shared JSONC editor in src/host/services/config), nothing is read or written here.
//
// Rules (services.md §6.2, Pi's own `updateMcpServerConfig` in dist/extensions/mcp/config.js):
//   - minimal edits: only the keys that change are touched; unknown keys (`$schema`, `protocol`, …) and
//     the order of everything else are kept;
//   - every entry is validated with `validateMcpServerConfig` before a proposal is produced;
//   - in a defining entry, `enabled: true` and `exposure: "codemode"` are Pi's defaults and are removed rather
//     than written; a project override keeps them, because it replaces the user-level value;
//   - new entries get `exposure: "hidden"` unless the caller chose one (services.md §6.8): the exposure is
//     adjusted once the first status check tells how many tools the server has.

import {
  findNamespaceClash,
  isMcpOverrideEntry,
  MCP_HOME_CWD,
  type McpExposure,
  type McpScope,
  type McpServerConfig,
  type McpValidationError,
  needsHomeCwd,
  packageRunnerRisk,
  validateMcpServerConfig,
} from "@shared/mcp";
import { ownValue, setOwn } from "@shared/objectKeys";
import type { ConfigProposal, ProposalKind, ProposalSummaryItem } from "@shared/proposals";
import type { McpServerDraft } from "@shared/protocol/settings";
import type { JsonPath } from "./ports";
import { type McpFileView, rawServers } from "./read";

export type JsonEdit = (text: string, path: JsonPath, value: unknown) => string;

export interface EditContext {
  edit: JsonEdit;
  now(): number;
  newId(): string;
}

export type McpProposalError =
  | { kind: "validation"; error: McpValidationError }
  /** The file does not parse; we refuse to edit what we cannot read. */
  | { kind: "parse-error"; detail?: string }
  /** No such server in that file. */
  | { kind: "not-found"; name: string }
  /** Nothing would change. */
  | { kind: "no-change" }
  /** Another extension replaced Pi's built-in MCP: the files do not affect sessions, editing is off. */
  | { kind: "read-only"; replacedBy: string }
  /** Project files are not edited in an untrusted VS Code workspace. */
  | { kind: "untrusted-workspace" }
  /** A project-scope change without an open workspace folder. */
  | { kind: "no-workspace" }
  /** Unknown preset or import candidate. */
  | { kind: "unknown"; id: string };

export type ProposalOutcome = { ok: true; proposal: ConfigProposal } | { ok: false; error: McpProposalError };

/** Pi's default exposure for new entries written by us (see the header). */
export const NEW_ENTRY_EXPOSURE: McpExposure = "hidden";

const STDIO_KEYS = ["command", "args", "env", "cwd"] as const;
const HTTP_KEYS = ["url", "headers", "oauth", "auth"] as const;
const COMMON_KEYS = ["exposure", "toolExposure", "enabled", "timeout", "description"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function toProjectScope(scope: McpScope): "user" | "project" {
  return scope === "project" ? "project" : "user";
}

function scopeOf(file: McpFileView): McpScope {
  return file.kind === "project-mcp.json" ? "project" : "global";
}

/** Applies the minimal set of edits that turns `before` into `after` below `path` (recursing into objects). */
export function diffEdits(text: string, edit: JsonEdit, path: JsonPath, before: unknown, after: unknown): string {
  if (sameJson(before, after)) return text;
  if (!isRecord(before) || !isRecord(after)) return edit(text, path, after);
  let out = text;
  for (const key of Object.keys(before)) {
    if (!(key in after)) out = edit(out, [...path, key], undefined);
  }
  for (const [key, value] of Object.entries(after)) {
    out = key in before ? diffEdits(out, edit, [...path, key], before[key], value) : edit(out, [...path, key], value);
  }
  return out;
}

/** Text of a brand-new `mcp.json` (Pi writes two-space JSON with a final newline). */
function freshFile(servers: Record<string, unknown>): string {
  return `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
}

function makeProposal(
  file: McpFileView,
  kind: ProposalKind,
  after: string,
  summary: ProposalSummaryItem[],
  ctx: EditContext,
): ProposalOutcome {
  const { snapshot } = file;
  if (after === snapshot.text) return { ok: false, error: { kind: "no-change" } };
  const creates = !snapshot.exists || snapshot.text.trim() === "";
  const proposal: ConfigProposal = {
    id: ctx.newId(),
    target: { kind: file.kind, path: snapshot.path, scope: toProjectScope(scopeOf(file)), exists: snapshot.exists },
    kind,
    baseHash: snapshot.hash,
    before: snapshot.text,
    after,
    summary: creates ? [{ code: "file-created", params: { path: snapshot.path } }, ...summary] : summary,
    affectsCli: true,
    followUp: ["reload-session"],
    createdAt: ctx.now(),
  };
  return { ok: true, proposal };
}

/** Whether the file can be edited: it is missing, empty (written from scratch) or a valid object. */
function editable(file: McpFileView): McpProposalError | undefined {
  if (file.unreadable) return { kind: "parse-error", ...(file.parseError ? { detail: file.parseError } : {}) };
  if (!file.snapshot.exists || file.snapshot.text.trim() === "") return undefined;
  return file.parseError === undefined ? undefined : { kind: "parse-error", detail: file.parseError };
}

/** Builds an `mcpServers` entry from a draft. `existing` supplies the kept `env` / header values. */
export function draftToEntry(
  draft: McpServerDraft,
  existing?: Record<string, unknown>,
  options: { defaultExposure?: McpExposure } = {},
): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  const keep = (source: unknown, keys: string[] | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!isRecord(source)) return out;
    for (const key of keys ?? []) {
      const value = source[key];
      if (typeof value === "string") out[key] = value;
    }
    return out;
  };
  if (draft.transport === "http") {
    if (draft.url !== undefined) entry.url = draft.url;
    const headers = { ...keep(existing?.headers, draft.keepHeaders), ...(draft.headers ?? {}) };
    if (Object.keys(headers).length > 0) entry.headers = headers;
  } else {
    if (draft.command !== undefined) entry.command = draft.command;
    if (draft.args && draft.args.length > 0) entry.args = [...draft.args];
    const env = { ...keep(existing?.env, draft.keepEnv), ...(draft.env ?? {}) };
    if (Object.keys(env).length > 0) entry.env = env;
    if (draft.cwd) entry.cwd = draft.cwd;
  }
  const exposure = draft.exposure ?? options.defaultExposure;
  if (exposure !== undefined) entry.exposure = exposure;
  if (draft.toolExposure && Object.keys(draft.toolExposure).length > 0) entry.toolExposure = { ...draft.toolExposure };
  if (draft.enabled === false) entry.enabled = false;
  if (draft.timeout !== undefined) entry.timeout = draft.timeout;
  if (draft.description) entry.description = draft.description;
  return entry;
}

/** Validation plus the namespace rule against the other servers Pi would load next to it. */
function validateEntry(
  name: string,
  entry: Record<string, unknown>,
  scope: McpScope,
  otherNames: Iterable<string>,
): { ok: true; config: McpServerConfig } | { ok: false; error: McpValidationError } {
  const validated = validateMcpServerConfig(name, entry, { scope });
  if (!validated.ok) return validated;
  const clash = findNamespaceClash(name, otherNames);
  if (clash) return { ok: false, error: { code: "namespace-clash", name, detail: clash } };
  return validated;
}

export interface NewServer {
  name: string;
  entry: Record<string, unknown>;
}

/**
 * Adds one or more servers to a file (manual add, preset, import). `otherNames` are the servers Pi would
 * load next to them from other files (for the namespace rule). A name that already exists in the file is an
 * error: use an update for that.
 */
export function proposeAddServers(
  file: McpFileView,
  servers: NewServer[],
  options: { kind: ProposalKind; otherNames?: Iterable<string> },
  ctx: EditContext,
): ProposalOutcome {
  const blocked = editable(file);
  if (blocked) return { ok: false, error: blocked };
  const scope = scopeOf(file);
  const existing = rawServers(file);
  const taken = new Set<string>([...Object.keys(existing), ...(options.otherNames ?? [])]);
  for (const { name, entry } of servers) {
    if (Object.hasOwn(existing, name))
      return { ok: false, error: { kind: "validation", error: { code: "namespace-clash", name, detail: name } } };
    taken.delete(name);
    const validated = validateEntry(name, entry, scope, taken);
    if (!validated.ok) return { ok: false, error: { kind: "validation", error: validated.error } };
    taken.add(name);
  }
  const summary: ProposalSummaryItem[] = servers.map(({ name }) => ({ code: "mcp-server-added", params: { name } }));
  if (!file.snapshot.exists || file.snapshot.text.trim() === "") {
    const all: Record<string, unknown> = {};
    for (const { name, entry } of servers) setOwn(all, name, entry);
    return makeProposal(file, options.kind, freshFile(all), summary, ctx);
  }
  let text = file.snapshot.text;
  for (const { name, entry } of servers) text = ctx.edit(text, ["mcpServers", name], entry);
  return makeProposal(file, options.kind, text, summary, ctx);
}

/**
 * Replaces the server `name` with the draft, keeping keys we do not manage (`type` when still consistent,
 * `oauth` / `auth` for HTTP servers, anything unknown). `draft.name` different from `name` renames it.
 */
export function proposeUpdateServer(
  file: McpFileView,
  name: string,
  draft: McpServerDraft,
  options: { otherNames?: Iterable<string> },
  ctx: EditContext,
): ProposalOutcome {
  const blocked = editable(file);
  if (blocked) return { ok: false, error: blocked };
  const servers = rawServers(file);
  const before = ownValue(servers, name);
  if (!isRecord(before)) return { ok: false, error: { kind: "not-found", name } };
  const scope = scopeOf(file);

  const next: Record<string, unknown> = { ...before };
  const managed = [...STDIO_KEYS, ...HTTP_KEYS.filter((k) => k === "url" || k === "headers"), ...COMMON_KEYS];
  for (const key of managed) delete next[key];
  if (draft.transport === "stdio") {
    delete next.oauth;
    delete next.auth;
  }
  if (next.type !== undefined) {
    const consistent = draft.transport === "stdio" ? next.type === "stdio" : next.type !== "stdio";
    if (!consistent) delete next.type;
  }
  const fromDraft = draftToEntry(draft, before);
  // Keep the order of the existing keys, then append new ones.
  const merged: Record<string, unknown> = {};
  for (const key of Object.keys(before)) {
    if (key in next) merged[key] = next[key];
    else if (key in fromDraft) merged[key] = fromDraft[key];
  }
  for (const [key, value] of Object.entries(fromDraft)) if (!(key in merged)) merged[key] = value;

  const newName = draft.name || name;
  const others = new Set<string>([...Object.keys(servers), ...(options.otherNames ?? [])]);
  others.delete(name);
  others.delete(newName);
  if (newName !== name && Object.hasOwn(servers, newName)) {
    return {
      ok: false,
      error: { kind: "validation", error: { code: "namespace-clash", name: newName, detail: newName } },
    };
  }
  const validated = validateEntry(newName, merged, scope, others);
  if (!validated.ok) return { ok: false, error: { kind: "validation", error: validated.error } };

  let text: string;
  if (newName === name) {
    text = diffEdits(file.snapshot.text, ctx.edit, ["mcpServers", name], before, merged);
  } else {
    text = ctx.edit(file.snapshot.text, ["mcpServers", name], undefined);
    text = ctx.edit(text, ["mcpServers", newName], merged);
  }
  const summary: ProposalSummaryItem[] = [
    { code: "mcp-server-updated", params: newName === name ? { name } : { name: newName, previousName: name } },
  ];
  return makeProposal(file, "update-mcp-server", text, summary, ctx);
}

export function proposeRemoveServer(file: McpFileView, name: string, ctx: EditContext): ProposalOutcome {
  const blocked = editable(file);
  if (blocked) return { ok: false, error: blocked };
  if (!(name in rawServers(file))) return { ok: false, error: { kind: "not-found", name } };
  const text = ctx.edit(file.snapshot.text, ["mcpServers", name], undefined);
  return makeProposal(file, "remove-mcp-server", text, [{ code: "mcp-server-removed", params: { name } }], ctx);
}

export interface ServerSettingsPatch {
  enabled?: boolean;
  exposure?: McpExposure;
  /** Replaces the whole map; an empty map removes `toolExposure`. */
  toolExposure?: Record<string, McpExposure>;
}

/**
 * Enable / disable, exposure and per-tool exposure of one server. In the project file, a missing entry for a
 * user-level server is created as an override when `createOverride` is set ("disable in this project").
 */
export function proposeServerSettings(
  file: McpFileView,
  name: string,
  patch: ServerSettingsPatch,
  options: { createOverride?: boolean; baseConfig?: McpServerConfig },
  ctx: EditContext,
): ProposalOutcome {
  const blocked = editable(file);
  if (blocked) return { ok: false, error: blocked };
  const servers = rawServers(file);
  const raw = ownValue(servers, name);
  const creating = raw === undefined && options.createOverride === true && file.kind === "project-mcp.json";
  if (!creating && !isRecord(raw)) return { ok: false, error: { kind: "not-found", name } };
  const before: Record<string, unknown> = isRecord(raw) ? raw : {};
  const override = creating || isMcpOverrideEntry(before);
  const next: Record<string, unknown> = { ...before };

  if (patch.enabled !== undefined) {
    if (patch.enabled && !override) delete next.enabled;
    else next.enabled = patch.enabled;
  }
  if (patch.exposure !== undefined) {
    if (patch.exposure === "codemode" && !override) delete next.exposure;
    else next.exposure = patch.exposure;
  }
  if (patch.toolExposure !== undefined) {
    if (Object.keys(patch.toolExposure).length === 0) delete next.toolExposure;
    else next.toolExposure = { ...patch.toolExposure };
  }

  const scope = scopeOf(file);
  const candidate = override ? { ...(options.baseConfig ?? {}), ...next } : next;
  if (!override || options.baseConfig) {
    const validated = validateMcpServerConfig(name, candidate, { scope: override ? "global" : scope });
    if (!validated.ok) return { ok: false, error: { kind: "validation", error: validated.error } };
  }

  const summary: ProposalSummaryItem[] = [];
  if (patch.enabled !== undefined) summary.push({ code: "mcp-enabled-set", params: { name, enabled: patch.enabled } });
  if (patch.exposure !== undefined)
    summary.push({ code: "mcp-exposure-set", params: { name, exposure: patch.exposure } });
  if (patch.toolExposure !== undefined) {
    for (const [tool, exposure] of Object.entries(patch.toolExposure)) {
      summary.push({ code: "mcp-exposure-set", params: { name, tool, exposure } });
    }
  }
  if (!file.snapshot.exists || file.snapshot.text.trim() === "") {
    return makeProposal(file, "update-mcp-server", freshFile({ [name]: next }), summary, ctx);
  }
  const text = creating
    ? ctx.edit(file.snapshot.text, ["mcpServers", name], next)
    : diffEdits(file.snapshot.text, ctx.edit, ["mcpServers", name], before, next);
  return makeProposal(file, "update-mcp-server", text, summary, ctx);
}

/**
 * Runs a user-level server that a package runner starts from the home folder (`cwd: "~"`), so a project's own copy
 * of the package or its registry settings cannot replace it (`packageRunnerRisk` is `"fixable"`).
 */
export function proposeHomeCwd(file: McpFileView, name: string, ctx: EditContext): ProposalOutcome {
  const blocked = editable(file);
  if (blocked) return { ok: false, error: blocked };
  const before = ownValue(rawServers(file), name);
  if (!isRecord(before)) return { ok: false, error: { kind: "not-found", name } };
  const validated = validateMcpServerConfig(name, before, { scope: scopeOf(file) });
  if (!validated.ok) return { ok: false, error: { kind: "validation", error: validated.error } };
  if (packageRunnerRisk(validated.config) !== "fixable") return { ok: false, error: { kind: "no-change" } };
  const text = ctx.edit(file.snapshot.text, ["mcpServers", name, "cwd"], MCP_HOME_CWD);
  return makeProposal(file, "update-mcp-server", text, [{ code: "mcp-server-updated", params: { name } }], ctx);
}

/**
 * A new user-level entry that a package runner starts gets `cwd: "~"` (`needsHomeCwd`): without a folder it would run
 * in each session's folder, where a project decides which package runs. Project entries are the project's own.
 */
export function withHomeCwd(name: string, entry: Record<string, unknown>, scope: McpScope): Record<string, unknown> {
  if (scope !== "global") return entry;
  const validated = validateMcpServerConfig(name, entry, { scope });
  return validated.ok && needsHomeCwd(validated.config) ? { ...entry, cwd: MCP_HOME_CWD } : entry;
}

/** Every server name defined in a file (for the namespace rule across files). */
export function serverNames(file: McpFileView | undefined): string[] {
  return Object.keys(rawServers(file));
}
