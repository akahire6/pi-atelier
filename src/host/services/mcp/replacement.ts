// Detects when Pi's built-in MCP support is not what sessions use (services.md §6.11):
//   - an extension that registers `/mcp`, such as `pi-mcp-adapter`, replaces it (Pi then does not read
//     `mcp.json` in sessions), or
//   - `"extensions": ["-builtin:mcp"]` in settings turns it off.
// Shell commands (`pi mcp list`) always use the built-in implementation, so status still works; editing is
// made read-only because the files would not affect sessions.
// Static detection reads settings and extension folders; a running session can confirm it from
// `get_commands` (`detectReplacementFromCommands`).

export interface McpReplacement {
  kind: "package" | "extension" | "disabled" | "command";
  /** Package source, extension path or command source; `-builtin:mcp` for `disabled`. */
  name: string;
}

export interface ReplacementInputs {
  /** Text of `<agentDir>/settings.json`, if any. */
  userSettings?: string;
  /** Text of `<project>/.pi/settings.json`, only when the project is trusted. */
  projectSettings?: string;
  /** Entry names in `<agentDir>/extensions` (auto-discovered extensions). */
  userExtensionEntries?: string[];
  /** Entry names in `<project>/.pi/extensions`, only when the project is trusted. */
  projectExtensionEntries?: string[];
}

const ADAPTER_PATTERN = /pi-mcp-adapter|mcp-adapter/i;
const BUILTIN_MCP = "builtin:mcp";

function parseSettings(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function packageSources(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") out.push(entry);
    else if (typeof entry === "object" && entry !== null && typeof (entry as { source?: unknown }).source === "string")
      out.push((entry as { source: string }).source);
  }
  return out;
}

/** `+builtin:mcp` / `-builtin:mcp` in the extensions list; project settings win over user settings. */
function builtinMcpState(settings: Record<string, unknown> | undefined): boolean | undefined {
  let state: boolean | undefined;
  for (const entry of stringList(settings?.extensions)) {
    const trimmed = entry.trim();
    if (trimmed === `-${BUILTIN_MCP}`) state = false;
    else if (trimmed === `+${BUILTIN_MCP}` || trimmed === BUILTIN_MCP) state = true;
  }
  return state;
}

function adapterIn(settings: Record<string, unknown> | undefined): McpReplacement | undefined {
  for (const source of packageSources(settings?.packages)) {
    if (ADAPTER_PATTERN.test(source)) return { kind: "package", name: source };
  }
  for (const entry of stringList(settings?.extensions)) {
    const trimmed = entry.trim();
    if (trimmed.startsWith("-") || trimmed.startsWith("!")) continue;
    if (ADAPTER_PATTERN.test(trimmed)) return { kind: "extension", name: trimmed.replace(/^\+/, "") };
  }
  return undefined;
}

export function detectMcpReplacement(inputs: ReplacementInputs): McpReplacement | undefined {
  const user = parseSettings(inputs.userSettings);
  const project = parseSettings(inputs.projectSettings);
  const found =
    adapterIn(project) ??
    adapterIn(user) ??
    [...(inputs.projectExtensionEntries ?? []), ...(inputs.userExtensionEntries ?? [])]
      .filter((name) => ADAPTER_PATTERN.test(name))
      .map((name): McpReplacement => ({ kind: "extension", name }))[0];
  if (found) return found;
  const state = builtinMcpState(project) ?? builtinMcpState(user);
  return state === false ? { kind: "disabled", name: `-${BUILTIN_MCP}` } : undefined;
}

/** A command as returned by RPC `get_commands`. */
export interface PiCommandInfo {
  name: string;
  source?: string;
  sourceInfo?: { path?: string; source?: string };
}

/**
 * From a running session's `get_commands`: an `/mcp` command that does not come from `builtin:mcp` means an
 * extension replaced the built-in support. Returns null when the built-in `/mcp` is present, undefined when
 * the list does not say (no `/mcp` at all: built-in MCP disabled or not loaded).
 */
export function detectReplacementFromCommands(commands: PiCommandInfo[]): McpReplacement | null | undefined {
  const mcp = commands.find((command) => command.name === "mcp");
  if (!mcp) return undefined;
  const path = mcp.sourceInfo?.path ?? "";
  if (path.startsWith("builtin:") || mcp.sourceInfo?.source === "builtin") return null;
  return { kind: "command", name: path || mcp.source || "extension" };
}
