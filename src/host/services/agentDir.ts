// Pi's agent directory and the files in it, resolved exactly as Pi 1.0.2 does
// (node_modules/@earendil-works/pi-coding-agent/dist/config.js `getAgentDir`, dist/utils/paths.js `normalizePath`).
//
// Public API
//   AGENT_DIR_ENV                       "PI_CODING_AGENT_DIR"
//   resolveAgentDir(options?)           the agent directory the Pi child process will use
//   agentPaths(agentDir)                absolute paths of models.json, settings.json, mcp.json, …
//   isAgentDirOverridden(env)           true when PI_CODING_AGENT_DIR is set (non-empty)
//
// Pass the environment the Pi child receives (process env + login shell + `piAtelier.pi.env`), not only the
// extension host's own environment: that is what decides which directory Pi reads.
// No `vscode` import.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Environment variable that overrides the agent directory (`<APP_NAME>_CODING_AGENT_DIR`, app name `pi`). */
export const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** `piConfig.configDir` of the Pi package: the agent dir defaults to `~/.pi/agent`. */
const CONFIG_DIR_NAME = ".pi";

export interface ResolveAgentDirOptions {
  /** Environment of the Pi child. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory. Defaults to `os.homedir()`. */
  homeDir?: string;
  platform?: NodeJS.Platform;
  /**
   * Pi leaves a relative override relative to its own working directory (the session's cwd). We need an
   * absolute path, so a relative value is resolved against this directory (default `process.cwd()`).
   */
  cwd?: string;
}

/** Git Bash / MSYS / Cygwin / WSL drive paths (`/c/Users/…`) → `C:\Users\…`, as Pi does on Windows. */
function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(filePath);
  if (!match) return filePath;
  const drive = (match[1] as string).toUpperCase();
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${drive}:\\${suffix ?? ""}`;
}

/** Pi's `normalizePath` with its defaults: no trimming, `~` expansion, `file://` URLs. */
function normalizeLikePi(input: string, homeDir: string, platform: NodeJS.Platform): string {
  let value = input;
  if (platform === "win32") value = normalizeWindowsShellPath(value);
  const p = platform === "win32" ? path.win32 : path.posix;
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"))) {
    return p.join(homeDir, value.slice(2));
  }
  if (/^file:\/\//.test(value)) return fileURLToPath(value);
  return value;
}

/** True when the agent directory is overridden through the environment. */
export function isAgentDirOverridden(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return Boolean(env[AGENT_DIR_ENV]);
}

/** The agent directory Pi uses for this environment (absolute). */
export function resolveAgentDir(options: ResolveAgentDirOptions = {}): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  const override = env[AGENT_DIR_ENV];
  // Pi tests the raw value for truthiness, so an empty string means "not set".
  if (override) {
    const normalized = normalizeLikePi(override, homeDir, platform);
    return p.isAbsolute(normalized) ? normalized : p.resolve(options.cwd ?? process.cwd(), normalized);
  }
  return p.join(homeDir, CONFIG_DIR_NAME, "agent");
}

export interface AgentPaths {
  agentDir: string;
  /** Custom providers and models (JSON with `//` comments and trailing commas). */
  modelsJson: string;
  /** Global settings (strict JSON, guarded by `proper-lockfile`). */
  settingsJson: string;
  /** Global MCP servers (strict JSON). */
  mcpJson: string;
  /** Pi's credentials. Read-only for us. */
  authJson: string;
  /** MCP OAuth state. Read-only for us. */
  mcpAuthJson: string;
  /** Project trust decisions. Read-only for us. */
  trustJson: string;
  sessionsDir: string;
}

export function agentPaths(agentDir: string): AgentPaths {
  const p = agentDir.includes("\\") && !agentDir.includes("/") ? path.win32 : path;
  return {
    agentDir,
    modelsJson: p.join(agentDir, "models.json"),
    settingsJson: p.join(agentDir, "settings.json"),
    mcpJson: p.join(agentDir, "mcp.json"),
    authJson: p.join(agentDir, "auth.json"),
    mcpAuthJson: p.join(agentDir, "mcp-auth.json"),
    trustJson: p.join(agentDir, "trust.json"),
    sessionsDir: p.join(agentDir, "sessions"),
  };
}

/** `<project>/.pi/mcp.json`: read by Pi only in trusted projects. */
export function projectMcpJsonPath(projectDir: string): string {
  return path.join(projectDir, CONFIG_DIR_NAME, "mcp.json");
}
