// The services' share of Pi's launch environment (src/host/extension.ts). Security audit 2026-12-03, B-5.

import { isReservedEnvName } from "@shared/env";

/**
 * MCP variables first, then the host's own values (web tools, output guard) so that they always win, and never a
 * reserved name from MCP (NODE_OPTIONS, PIA_*, …): a variable stored for an MCP server must not change how Pi runs.
 * The session adds the bridge token and PIA_PROJECT_TRUST after this.
 */
export function composeLaunchEnv(parts: {
  mcp: Record<string, string>;
  web: Record<string, string>;
  guard: Record<string, string>;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parts.mcp)) if (!isReservedEnvName(name)) env[name] = value;
  return { ...env, ...parts.web, ...parts.guard };
}
