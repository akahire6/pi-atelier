// Pi's model and command descriptions → view-model data.

import { BRIDGE_COMMAND } from "@shared/protocol/bridge";
import { THINKING_LEVELS, type ThinkingLevel } from "@shared/protocol/common";
import type { PiModel, RpcSlashCommand } from "@shared/protocol/pi-rpc";
import type { ModelOptionVM, ModelVM, SlashCommandVM } from "@shared/protocol/viewmodel";

/** True for endpoints on this machine (or a tunnel to it): drives the local-LLM indicators. */
export function isLoopbackUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      host === "localhost" || host === "::1" || host.endsWith(".localhost") || /^127\./.test(host) || host === "0.0.0.0"
    );
  } catch {
    return false;
  }
}

export function toModelVM(model: PiModel, thinking: ThinkingLevel, levels: readonly ThinkingLevel[]): ModelVM {
  const vm: ModelVM = {
    provider: model.provider,
    id: model.id,
    vision: Array.isArray(model.input) && model.input.includes("image"),
    reasoning: model.reasoning === true,
    local: isLoopbackUrl(model.baseUrl),
    health: "unknown",
    thinking,
    thinkingLevels: sortLevels(levels.length > 0 ? levels : ["off"]),
  };
  if (model.name && model.name !== model.id) vm.name = model.name;
  if (typeof model.contextWindow === "number" && model.contextWindow > 0) vm.contextWindow = model.contextWindow;
  if (typeof model.maxTokens === "number" && model.maxTokens > 0) vm.maxTokens = model.maxTokens;
  return vm;
}

export function toModelOption(model: PiModel, current: { provider: string; id: string } | null): ModelOptionVM {
  const option: ModelOptionVM = {
    provider: model.provider,
    id: model.id,
    vision: Array.isArray(model.input) && model.input.includes("image"),
    reasoning: model.reasoning === true,
    local: isLoopbackUrl(model.baseUrl),
    current: current !== null && current.provider === model.provider && current.id === model.id,
  };
  if (model.name && model.name !== model.id) option.name = model.name;
  if (typeof model.contextWindow === "number" && model.contextWindow > 0) option.contextWindow = model.contextWindow;
  return option;
}

export function sortLevels(levels: readonly ThinkingLevel[]): ThinkingLevel[] {
  const known = new Set(levels);
  return THINKING_LEVELS.filter((level) => known.has(level));
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Built-in commands this chat implements itself (`slash.run`). Descriptions are left to the webview, which
 * localizes them by name.
 */
export const BUILTIN_COMMANDS: readonly SlashCommandVM[] = [
  { name: "compact", source: "builtin", supported: true, argHint: "[instructions]" },
  { name: "model", source: "builtin", supported: true },
  { name: "thinking", source: "builtin", supported: true },
  { name: "mode", source: "builtin", supported: true, argHint: "[ask|acceptEdits|auto|plan]" },
  { name: "name", source: "builtin", supported: true, argHint: "<name>" },
  { name: "copy", source: "builtin", supported: true },
  { name: "export", source: "builtin", supported: true },
  { name: "tree", source: "builtin", supported: true },
];

/**
 * Built-ins an incognito chat does not offer (core.md §9.6): `/export` writes the conversation to a file (and Pi
 * refuses to export a session it keeps in memory), `/tree` shows the Session tree view, which reads the session file.
 */
export const INCOGNITO_UNAVAILABLE_COMMANDS: ReadonlySet<string> = new Set(["export", "tree"]);

/** The built-in commands of a chat. */
export function builtinCommands(incognito = false): SlashCommandVM[] {
  return BUILTIN_COMMANDS.filter((command) => !(incognito && INCOGNITO_UNAVAILABLE_COMMANDS.has(command.name)));
}

/** The `/` popup: our built-ins, then Pi's extension commands, prompt templates and skills (never the bridge). */
export function slashCommands(commands: readonly RpcSlashCommand[], incognito = false): SlashCommandVM[] {
  const out: SlashCommandVM[] = builtinCommands(incognito);
  const builtinNames = new Set(BUILTIN_COMMANDS.map((c) => c.name));
  for (const command of commands) {
    if (command.name === BRIDGE_COMMAND || builtinNames.has(command.name)) continue;
    const vm: SlashCommandVM = {
      name: command.name,
      source: command.source === "prompt" ? "prompt" : command.source === "skill" ? "skill" : "extension",
      supported: true,
    };
    if (command.description) vm.description = command.description;
    const scope = command.sourceInfo?.scope;
    if (scope === "user") vm.scope = "user";
    else if (scope === "project") vm.scope = "project";
    else if (scope === "temporary") vm.scope = "temporary";
    out.push(vm);
  }
  return out;
}
