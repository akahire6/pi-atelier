// Which tool calls the bridge lets through on its own (`autoAllow`), and how Pi's tool list is reported.
// This is the only policy inside the bridge; everything else is decided by the host (docs/design/core.md 4.4).

import type { BridgeAutoAllow, BridgeToolInfo, ToolHints } from "@shared/protocol/bridge";

/** The subset of Pi's `ToolInfo` (from `pi.getAllTools()`) the bridge reads. */
export interface ToolInfoLike {
  name: string;
  exposure?: string;
  namespace?: { name: string };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  sourceInfo?: { path?: string; source?: string };
}

/**
 * Built-in tools that only read. They pass in `readOnly` only when Pi itself provides them
 * (`sourceInfo.source === "builtin"`): an extension that registers its own `read` is gated.
 * `codemode` and `tool_search` pass because every call they make is gated on its own.
 */
export const READ_ONLY_BUILTINS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "codemode",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/** Tools that write files; they round-trip in `nonWrites` so the host can checkpoint them. */
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

export function isBuiltin(info: ToolInfoLike | undefined): boolean {
  return info?.sourceInfo?.source === "builtin";
}

/** MCP-style hints in the protocol's shape. Undefined when the tool declares none. */
export function toolHints(info: ToolInfoLike | undefined): ToolHints | undefined {
  const a = info?.annotations;
  if (!a) return undefined;
  const hints: ToolHints = {};
  if (typeof a.readOnlyHint === "boolean") hints.readOnly = a.readOnlyHint;
  if (typeof a.destructiveHint === "boolean") hints.destructive = a.destructiveHint;
  if (typeof a.idempotentHint === "boolean") hints.idempotent = a.idempotentHint;
  if (typeof a.openWorldHint === "boolean") hints.openWorld = a.openWorldHint;
  return Object.keys(hints).length > 0 ? hints : undefined;
}

/**
 * True when the bridge may run the call without asking the host.
 *
 * `readOnly` follows MCP semantics for missing hints: a tool without `openWorldHint: false` may reach an open
 * world, so only tools that say `readOnlyHint: true` and `openWorldHint: false` pass by their hints. Unknown
 * tools (no info) never pass. Any unexpected `autoAllow` value is treated as `readOnly`.
 */
export function autoAllows(autoAllow: BridgeAutoAllow, tool: string, info: ToolInfoLike | undefined): boolean {
  if (autoAllow === "all") return true;
  if (autoAllow === "nonWrites") return !FILE_WRITE_TOOLS.has(tool);
  if (!info) return false;
  if (READ_ONLY_BUILTINS.has(tool) && isBuiltin(info)) return true;
  return info.annotations?.readOnlyHint === true && info.annotations.openWorldHint === false;
}

/** Where a tool comes from, as reported to the host: `builtin`, `mcp:<server>`, or the extension's path. */
export function toolSource(info: ToolInfoLike): string | undefined {
  const ns = info.namespace?.name;
  if (ns?.startsWith("mcp__")) return `mcp:${ns.slice("mcp__".length)}`;
  if (isBuiltin(info)) return "builtin";
  return info.sourceInfo?.path || info.sourceInfo?.source || undefined;
}

export function toolList(all: readonly ToolInfoLike[], active: readonly string[]): BridgeToolInfo[] {
  const activeSet = new Set(active);
  return all.map((info) => {
    const out: BridgeToolInfo = { name: info.name, active: activeSet.has(info.name) };
    const source = toolSource(info);
    if (source !== undefined) out.source = source;
    if (typeof info.exposure === "string") out.exposure = info.exposure;
    const hints = toolHints(info);
    if (hints) out.hints = hints;
    return out;
  });
}
