// Builds the MCP tab of the settings snapshot (`McpTab`) from the merged configuration and the last status
// check. Literal `env` / header values never appear: only `describeConfigValue` results.

import {
  describeConfigValue,
  getMcpToolExposure,
  isHttpServer,
  type McpExposure,
  type McpListServer,
  type McpServerConfig,
  type McpValueInfo,
  packageRunnerRisk,
} from "@shared/mcp";
import type { ConfigFileInfo, McpImportCandidate, McpServerVM, McpTab, McpToolVM } from "@shared/protocol/settings";
import { starPatternMatcher } from "@shared/wildcard";
import { presetVMs } from "./presets";
import type { McpConfigView, McpFileView, McpServerEntry } from "./read";
import type { McpReplacement } from "./replacement";
import { missingVariables } from "./secrets";
import type { McpStatusResult } from "./status";

export type McpStatusState = McpTab["status"]["state"];

function describeMap(map: Record<string, string> | undefined): Record<string, McpValueInfo> | undefined {
  if (!map || Object.keys(map).length === 0) return undefined;
  return Object.fromEntries(Object.entries(map).map(([key, value]) => [key, describeConfigValue(value)]));
}

function patternMatches(pattern: string, tool: string): boolean {
  if (!pattern.includes("*")) return pattern === tool;
  // Without backtracking: `a*a*…b` against a long tool name must not stall the host (security audit R-2).
  return starPatternMatcher(pattern).test(tool);
}

/** Whether a `toolExposure` entry (exact or pattern) applies to the tool. */
export function hasToolOverride(config: McpServerConfig, tool: string): boolean {
  return Object.keys(config.toolExposure ?? {}).some((key) => patternMatches(key, tool));
}

export function toolVMs(config: McpServerConfig, tools: string[]): McpToolVM[] {
  return tools.map((name) => ({
    name,
    exposure: getMcpToolExposure(config, name),
    overridden: hasToolOverride(config, name),
  }));
}

/** HTTP servers without an Authorization header (and without `auth`) sign in with OAuth when they answer 401. */
export function usesOAuth(config: McpServerConfig): boolean {
  if (!isHttpServer(config)) return false;
  if (config.auth) return false;
  if (config.oauth) return true;
  return !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
}

export function serverVM(
  entry: McpServerEntry,
  listed: McpListServer | undefined,
  hasVariable: (name: string) => boolean,
): McpServerVM {
  const { config } = entry;
  const vm: McpServerVM = {
    name: entry.name,
    scope: entry.scope,
    source: entry.source,
    transport: isHttpServer(config) ? "http" : "stdio",
    missingEnv: missingVariables(config, hasVariable),
  };
  if (entry.overriddenBy) vm.overriddenBy = entry.overriddenBy;
  if (config.exposure !== undefined) vm.exposure = config.exposure;
  if (config.toolExposure !== undefined) vm.toolExposure = { ...config.toolExposure };
  if (config.enabled !== undefined) vm.enabled = config.enabled;
  if (config.timeout !== undefined) vm.timeout = config.timeout;
  if (config.description !== undefined) vm.description = config.description;
  if (isHttpServer(config)) {
    vm.url = config.url;
    const headers = describeMap(config.headers);
    if (headers) vm.headers = headers;
    if (usesOAuth(config)) vm.usesOAuth = true;
  } else {
    vm.command = config.command;
    if (config.args) vm.args = [...config.args];
    if (config.cwd) vm.cwd = config.cwd;
    // A user-level server runs in every project: flag one that a project's own packages could replace (audit S-1).
    const risk = entry.scope === "global" ? packageRunnerRisk(config) : undefined;
    if (risk) vm.packageRunner = risk;
    const env = describeMap(config.env);
    if (env) vm.env = env;
  }
  if (listed) {
    vm.state = listed.state;
    vm.tools = toolVMs(config, listed.tools);
    if (listed.resources !== undefined) vm.resources = listed.resources;
    if (listed.error !== undefined) vm.error = listed.error;
  }
  return vm;
}

export function fileInfo(file: McpFileView): ConfigFileInfo {
  const info: ConfigFileInfo = { kind: file.kind, path: file.snapshot.path, exists: file.snapshot.exists };
  if (file.parseError !== undefined) info.parseError = file.parseError;
  return info;
}

export interface McpTabInput {
  view: McpConfigView;
  /** Path to show for the project file when no workspace is open. */
  projectPathFallback: string;
  statusState: McpStatusState;
  status?: McpStatusResult;
  candidates: McpImportCandidate[];
  replacement?: McpReplacement;
  contextWindow?: number;
  hasVariable: (name: string) => boolean;
}

export function buildMcpTab(input: McpTabInput): McpTab {
  const { view, status } = input;
  const listed = (name: string) =>
    status?.ok ? status.list.servers.find((server) => server.name === name) : undefined;
  const project: ConfigFileInfo = view.project
    ? fileInfo(view.project)
    : { kind: "project-mcp.json", path: input.projectPathFallback, exists: false };
  const tab: McpTab = {
    userFile: fileInfo(view.user),
    projectFile: project,
    servers: view.servers.map((entry) => serverVM(entry, listed(entry.name), input.hasVariable)),
    validationErrors: view.errors,
    status: {
      state: input.statusState,
      errors: status?.ok ? status.list.errors : [],
    },
    importCandidates: input.candidates,
    presets: presetVMs(view.servers, input.hasVariable),
  };
  if (status) tab.status.checkedAt = status.checkedAt;
  if (status?.ok && status.list.note !== undefined) tab.status.note = status.list.note;
  if (input.replacement) tab.replacedBy = input.replacement.name;
  if (input.contextWindow !== undefined) tab.contextWindow = input.contextWindow;
  return tab;
}

/** Tools whose effective exposure is `direct` (what a request pays for). */
export function directTools(config: McpServerConfig, tools: string[]): string[] {
  return tools.filter((tool) => getMcpToolExposure(config, tool) === ("direct" satisfies McpExposure));
}
