// Which tool calls the bridge lets through on its own (`autoAllow`), and how Pi's tool list is reported.
// This is the only policy inside the bridge; everything else is decided by the host (docs/design/core.md 4.4).
// The rule itself is shared (`bridgeAutoAllows` in @shared/approval) so the host can tell when a call that should
// have been gated was not.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRIDGE_READ_ONLY_TOOLS, bridgeAutoAllows, mayTouchDisk, type ReadScope } from "@shared/approval";
import type { BridgeAutoAllow, BridgeConfig, BridgeToolInfo, ToolHints } from "@shared/protocol/bridge";
import type { FsView } from "@shared/treeScan";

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
 * (`sourceInfo.source === "builtin"`): an extension that registers its own `read` is gated. `read`, `grep`, `find`
 * and `ls` pass only while their path stays inside the workspace folders and off the secret globs.
 * `codemode` and `tool_search` pass because every call they make is gated on its own.
 */
export const READ_ONLY_BUILTINS: ReadonlySet<string> = BRIDGE_READ_ONLY_TOOLS;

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
 * Tool hints never let a call pass here: whether a tool that calls itself read-only may run depends on the mode
 * and on workspace trust, which only the host knows (plan mode and untrusted workspaces ask). Unknown tools (no
 * info) never pass. Reads outside `scope` (or without a scope) go to the host. Any unexpected `autoAllow` value is
 * treated as `readOnly`. While a call that may change the disk runs in the same batch (`diskSettled` false), no read
 * passes on what the disk shows: it goes to the host.
 */
export function autoAllows(
  autoAllow: BridgeAutoAllow,
  tool: string,
  info: ToolInfoLike | undefined,
  input?: unknown,
  scope?: ReadScope,
  diskSettled = true,
): boolean {
  if (autoAllow === "all") return true;
  if (autoAllow === "nonWrites") return !FILE_WRITE_TOOLS.has(tool);
  return bridgeAutoAllows("readOnly", tool, isBuiltin(info), input, scope, diskSettled);
}

/** Where reads may go without asking: the configured workspace folders (default: the working directory). */
export function readScope(config: BridgeConfig, cwd: string | undefined): ReadScope | undefined {
  if (cwd === undefined || cwd === "") return undefined;
  const workspaceFolders = config.roots ?? [cwd];
  // The shared policy never touches a network path outside the roots (security audit B-1); these guards hold too.
  const allowed = (p: string) => mayTouchDisk(p, { workspaceFolders });
  return {
    cwd,
    home: os.homedir(),
    workspaceFolders,
    // The grep tool runs rg from Pi's own working directory, which is this process's.
    processCwd: process.cwd(),
    realPath: (p) => (allowed(p) ? realPathOf(p) : undefined),
    fs: {
      kind: (p) => (allowed(p) ? nodeFsView.kind(p) : undefined),
      list: (p) => (allowed(p) ? nodeFsView.list(p) : undefined),
      readText: (p) => (allowed(p) ? nodeFsView.readText(p) : undefined),
    },
  };
}

/** Ignore files larger than this are not read (their rules are then not followed, which only reads more). */
const IGNORE_FILE_MAX_BYTES = 256 * 1024;

/**
 * The file system as the shared policy reads it (`FsView`): the bridge judges a `grep` of a folder by what it would
 * reach, and `read` by the name Pi would open (security audit A-6, A-7). Same as the host's `nodeFsView`.
 */
export const nodeFsView: FsView = {
  kind(absolute) {
    try {
      const st = fs.statSync(absolute, { throwIfNoEntry: false });
      if (st === undefined) return undefined;
      return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
    } catch {
      return undefined;
    }
  },
  list(absolute) {
    try {
      return fs.readdirSync(absolute, { withFileTypes: true }).map((d) => ({
        name: d.name,
        kind: d.isSymbolicLink() ? "link" : d.isDirectory() ? "dir" : d.isFile() ? "file" : "other",
      }));
    } catch {
      return undefined;
    }
  },
  readText(absolute) {
    try {
      const st = fs.statSync(absolute, { throwIfNoEntry: false });
      if (st === undefined || !st.isFile() || st.size > IGNORE_FILE_MAX_BYTES) return undefined;
      return fs.readFileSync(absolute, "utf8");
    } catch {
      return undefined;
    }
  },
};

/**
 * The real path of `absolute` with symbolic links resolved: of the path itself, or for a path that does not exist
 * yet, of its nearest existing parent with the remaining names appended. Undefined when where it leads cannot be
 * told: only a missing name (`ENOENT`, `ENOTDIR`) lets the parent decide; a link loop, a path too long, a folder that
 * cannot be read or a dangling link (writing through it creates its target) cannot be resolved, and the call goes to
 * the host. Same as the host's `realPathOf` (src/host/session/realPath.ts).
 */
export function realPathOf(absolute: string): string | undefined {
  let current = absolute;
  const rest: string[] = [];
  for (let depth = 0; depth < 1024; depth++) {
    try {
      const real = fs.realpathSync.native(current);
      if (rest.length === 0) return real;
      // Only the root exists: no link can redirect the path, so it is its own real path. Kept as written, so a
      // drive-less /w/a.ts does not become C:\w\a.ts on Windows (the policy compares it with the text).
      if (path.dirname(current) === current) return absolute;
      return path.join(real, ...[...rest].reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || isLink(current)) return undefined;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      rest.push(path.basename(current));
      current = parent;
    }
  }
  return undefined;
}

/** True when `absolute` itself is a symbolic link (not followed). */
function isLink(absolute: string): boolean {
  try {
    return fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    return false;
  }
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
