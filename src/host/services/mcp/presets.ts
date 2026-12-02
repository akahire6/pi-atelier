// Ready-made server entries (services.md §6.9). The Brave Search preset runs the official server limited to
// two tools, declared directly (the right shape for small local models).

import { MCP_PRESETS, type McpPreset, type McpServerConfig } from "@shared/mcp";
import type { McpPresetVM } from "@shared/protocol/settings";
import { type McpSecretChoice, resolveSecretChoice } from "./secrets";

export function findPreset(id: string): McpPreset | undefined {
  return MCP_PRESETS.find((preset) => preset.id === id);
}

/** npm package name without a version (`@scope/name@1.2.3` → `@scope/name`). */
function withoutVersion(spec: string): string {
  return /^(@?[^@]+)(@.*)?$/.exec(spec)?.[1] ?? spec;
}

/** The package a `npx -y <package> …` style entry runs: the first argument that is not an option. */
function packageOf(config: McpServerConfig): string | undefined {
  const args = (config as { args?: string[] }).args ?? [];
  const found = args.find((arg) => !arg.startsWith("-"));
  return found === undefined ? undefined : withoutVersion(found);
}

/** A configured server that already is this preset: same name, or the same npm package. */
export function presetInstalledAs(
  preset: McpPreset,
  servers: { name: string; config: McpServerConfig }[],
): string | undefined {
  const byName = servers.find((server) => server.name === preset.name);
  if (byName) return byName.name;
  const pkg = packageOf(preset.config);
  if (!pkg) return undefined;
  return servers.find((server) => packageOf(server.config) === pkg)?.name;
}

export function presetVMs(
  servers: { name: string; config: McpServerConfig }[],
  hasVariable: (name: string) => boolean,
): McpPresetVM[] {
  return MCP_PRESETS.map((preset) => ({
    id: preset.id,
    name: preset.name,
    installed: presetInstalledAs(preset, servers) !== undefined,
    missingEnv: preset.requiredEnv.filter((name) => !hasVariable(name)),
  }));
}

/**
 * The preset entry with the user's choice for each required variable. Without a choice the entry keeps its
 * `${VAR}` reference (the user provides the variable some other way).
 */
export function presetEntry(
  preset: McpPreset,
  choices: Record<string, McpSecretChoice | undefined>,
): { entry: Record<string, unknown>; store: { variable: string; value: string }[]; literalWarning: boolean } {
  const entry = structuredClone(preset.config) as unknown as Record<string, unknown>;
  const env = { ...((entry.env as Record<string, string> | undefined) ?? {}) };
  const store: { variable: string; value: string }[] = [];
  let literalWarning = false;
  for (const variable of preset.requiredEnv) {
    const choice = choices[variable];
    if (!choice) continue;
    const resolved = resolveSecretChoice(choice);
    // The entry refers to the variable under its own name; a choice may store it under another name.
    env[variable] = resolved.written;
    if (resolved.store) store.push(resolved.store);
    literalWarning ||= resolved.literalWarning;
  }
  entry.env = env;
  return { entry, store, literalWarning };
}
