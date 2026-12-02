// Approval policy: classifies a tool call and decides whether it runs, asks the user, or is refused.
//
// Everything here is pure and platform-neutral. The bridge (inside Pi) forwards tool calls to the
// extension host, the host builds an `ApprovalRequest` and calls `decide()`. Evaluation order:
//
//   1. deny rules            — always win, in every mode
//   2. mode ceiling          — what a mode (or an untrusted workspace) forbids regardless of rules
//   3. allow rules           — session / workspace / user
//   4. mode default
//
// Bash rules are a convenience, not a security boundary: a shell command can do anything, and the
// lexical analysis below only decides when it is reasonable to stop asking.

import type { PermissionMode, ToolCallId, ToolKind } from "@shared/protocol/common";

// ---------------------------------------------------------------------------------------------
// Paths (pure string logic; works for POSIX and Windows paths without `node:path`)
// ---------------------------------------------------------------------------------------------

export type PathStyle = "posix" | "win32";

const WIN_DRIVE = /^[A-Za-z]:(?:[\\/]|$)/;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Guesses the path flavor from an absolute path (drive letter or UNC prefix means Windows). */
export function pathStyleOf(absolutePath: string): PathStyle {
  return WIN_DRIVE.test(absolutePath) || absolutePath.startsWith("\\\\") ? "win32" : "posix";
}

export function isAbsolutePath(p: string, style: PathStyle = pathStyleOf(p)): boolean {
  if (style === "win32") return WIN_DRIVE.test(p) || p.startsWith("\\") || p.startsWith("/");
  return p.startsWith("/");
}

/**
 * Resolves `.` and `..` and returns the path with forward slashes and no trailing slash.
 * Windows drive letters are upper-cased. Backslashes are separators only for Windows paths:
 * on POSIX a backslash is an ordinary file-name character.
 */
export function normalizePath(p: string, style: PathStyle = pathStyleOf(p)): string {
  let rest = style === "win32" ? p.replace(/\\/g, "/") : p;
  let prefix = "";
  if (style === "win32") {
    const drive = /^([A-Za-z]):/.exec(rest);
    const unc = /^\/\/([^/]+)\/([^/]+)/.exec(rest);
    if (drive) {
      prefix = `${(drive[1] ?? "").toUpperCase()}:`;
      rest = rest.slice(2);
    } else if (unc) {
      prefix = `//${unc[1]}/${unc[2]}`;
      rest = rest.slice(unc[0].length);
    }
  }
  const rooted = rest.startsWith("/") || prefix !== "";
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!rooted) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  const body = parts.join("/");
  if (rooted) return body === "" ? `${prefix}/` : `${prefix}/${body}`;
  return body === "" ? "." : body;
}

function foldCase(p: string, style: PathStyle): string {
  return style === "win32" ? p.toLowerCase() : p;
}

/** Path of `target` relative to `root` (forward slashes), or undefined when `target` is not inside `root`. */
export function relativePath(root: string, target: string, style: PathStyle = pathStyleOf(root)): string | undefined {
  const a = normalizePath(root, style);
  const b = normalizePath(target, style);
  const base = a.endsWith("/") ? a : `${a}/`;
  if (foldCase(b, style) === foldCase(a, style)) return "";
  if (foldCase(b, style).startsWith(foldCase(base, style))) return b.slice(base.length);
  return undefined;
}

export function isPathInside(root: string, target: string, style: PathStyle = pathStyleOf(root)): boolean {
  return relativePath(root, target, style) !== undefined;
}

/** Git Bash / MSYS / Cygwin / WSL drive paths (`/c/Users`, `/mnt/c/Users`) to `C:/Users`. Mirrors Pi. */
function fromShellDrivePath(p: string): string {
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\")) return p;
  const m = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(p);
  if (!m) return p;
  return `${(m[1] ?? "").toUpperCase()}:/${m[2] ?? ""}`;
}

function fileUrlToPath(value: string, style: PathStyle): string {
  try {
    const url = new URL(value);
    const pathname = decodeURIComponent(url.pathname);
    if (style !== "win32") return pathname;
    if (url.host) return `//${url.host}${pathname}`;
    return pathname.replace(/^\/([A-Za-z]:)/, "$1");
  } catch {
    return value;
  }
}

/**
 * Resolves a path argument of a Pi file tool the way Pi does (`resolveToCwd`): Unicode spaces become
 * ASCII spaces, a leading `@` is dropped, `~` expands to the home directory, `file://` URLs are accepted,
 * relative paths resolve against the session's working directory. The result is absolute and normalized.
 * Symbolic links are not followed; callers that can should compare real paths as well.
 */
export function resolveToolPath(rawPath: string, cwd: string, home: string): string {
  const style = pathStyleOf(cwd);
  let p = rawPath.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (style === "win32") p = fromShellDrivePath(p);
  if (p === "~") p = home;
  else if (p.startsWith("~/") || (style === "win32" && p.startsWith("~\\"))) p = `${home}/${p.slice(2)}`;
  if (/^file:\/\//i.test(p)) p = fileUrlToPath(p, style);
  if (isAbsolutePath(p, style)) {
    if (style === "win32" && !WIN_DRIVE.test(p) && !/^[\\/]{2}/.test(p)) {
      // Rooted without a drive: same drive as the working directory.
      const drive = /^[A-Za-z]:/.exec(cwd);
      if (drive) p = `${drive[0]}${p}`;
    }
    return normalizePath(p, style);
  }
  return normalizePath(`${cwd}/${p}`, style);
}

// ---------------------------------------------------------------------------------------------
// Globs (`*` within a path segment, `**` across segments, `?` one character, `\` escapes)
// ---------------------------------------------------------------------------------------------

function escapeRegExp(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** Escapes glob metacharacters so a literal path can be used as a glob. */
export function escapeGlob(literal: string): string {
  return literal.replace(/[\\*?]/g, "\\$&");
}

// Compiles a glob. Globs always use forward slashes; a leading or inner "**" followed by "/" also matches zero directories.
export function globToRegExp(glob: string, options: { caseInsensitive?: boolean } = {}): RegExp {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === "\\" && i + 1 < glob.length) {
      re += escapeRegExp(glob.charAt(i + 1));
      i += 2;
    } else if (c === "*" && glob.charAt(i + 1) === "*") {
      if (glob.charAt(i + 2) === "/") {
        re += "(?:.*/)?";
        i += 3;
      } else {
        re += ".*";
        i += 2;
      }
    } else if (c === "*") {
      re += "[^/]*";
      i += 1;
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += escapeRegExp(c);
      i += 1;
    }
  }
  return new RegExp(`${re}$`, options.caseInsensitive ? "i" : "");
}

export interface PathInfo {
  /** Absolute, normalized, forward slashes. */
  absolute: string;
  insideWorkspace: boolean;
  /** Path relative to the innermost workspace folder that contains it (forward slashes). */
  workspaceRelative?: string;
  /** Matches an always-confirm glob (`.git`, `.env`, …). Never auto-approved in `ask` / `acceptEdits`. */
  isProtected: boolean;
}

export interface PathContext {
  /** Working directory of the Pi session. */
  cwd: string;
  /** Home directory, for `~` expansion. */
  home: string;
  /** Absolute paths of the workspace folders. Usually contains `cwd`. */
  workspaceFolders: readonly string[];
  /** Always-confirm globs. Defaults to `DEFAULT_PROTECTED_GLOBS`. */
  protectedGlobs?: readonly string[];
}

/** Files whose modification can execute code or leak credentials on its own. */
export const DEFAULT_PROTECTED_GLOBS: readonly string[] = [
  "**/.git/**",
  "**/.env",
  "**/.env.*",
  "**/.pi/**",
  "**/.vscode/**",
  "**/.ssh/**",
  "**/.gnupg/**",
  "**/.aws/**",
  "**/.npmrc",
  "**/.netrc",
];

/** A glob matches when it matches the absolute path or the workspace-relative path. */
export function matchPathGlob(glob: string, info: PathInfo, caseInsensitive = false): boolean {
  const re = globToRegExp(glob, { caseInsensitive });
  return re.test(info.absolute) || (info.workspaceRelative !== undefined && re.test(info.workspaceRelative));
}

export function describePath(rawPath: string, ctx: PathContext): PathInfo {
  const style = pathStyleOf(ctx.cwd);
  const absolute = resolveToolPath(rawPath, ctx.cwd, ctx.home);
  let workspaceRelative: string | undefined;
  for (const folder of ctx.workspaceFolders) {
    const rel = relativePath(folder, absolute, style);
    if (rel !== undefined && (workspaceRelative === undefined || rel.length < workspaceRelative.length)) {
      workspaceRelative = rel;
    }
  }
  const info: PathInfo = { absolute, insideWorkspace: workspaceRelative !== undefined, isProtected: false };
  if (workspaceRelative !== undefined) info.workspaceRelative = workspaceRelative;
  // Case-insensitive on purpose: `.GIT/config` is `.git/config` on macOS and Windows.
  info.isProtected = (ctx.protectedGlobs ?? DEFAULT_PROTECTED_GLOBS).some((glob) => matchPathGlob(glob, info, true));
  return info;
}

// ---------------------------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------------------------

export interface UrlInfo {
  /** Normalized URL. */
  href: string;
  /** Scheme without the colon. */
  scheme: string;
  /** Lower-cased host name without port. */
  host: string;
  /** Loopback, private-range, link-local or intranet host. Judged from the name alone, not from DNS. */
  privateAddress: boolean;
  /** The URL appeared verbatim in a user message or in search results of this session. */
  seen: boolean;
}

const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".intranet", ".lan", ".home", ".corp", ".home.arpa"];

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return undefined;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  return octets.every((o) => o <= 255) ? octets : undefined;
}

function isPrivateIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const h = address.replace(/%.*$/, "");
  if (h === "::" || h === "::1") return true;
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (dotted) {
    const v4 = parseIpv4(dotted[1] ?? "");
    return v4 ? isPrivateIpv4(v4) : true;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const hi = Number.parseInt(mapped[1] ?? "0", 16);
    const lo = Number.parseInt(mapped[2] ?? "0", 16);
    return isPrivateIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  if (h.startsWith("::")) return true; // other IPv4-compatible / reserved forms
  const first = Number.parseInt(h.split(":")[0] ?? "", 16);
  if (Number.isNaN(first)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * True for hosts that are obviously local or private by name. This is a lexical check used for the
 * approval decision; the web tools additionally verify the resolved addresses before connecting.
 */
export function isPrivateHost(hostname: string): boolean {
  let h = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "") return true;
  if (h.includes(":")) return isPrivateIpv6(h);
  const v4 = parseIpv4(h);
  if (v4) return isPrivateIpv4(v4);
  if (h === "localhost" || !h.includes(".")) return true; // single-label names are intranet hosts
  return PRIVATE_SUFFIXES.some((suffix) => h.endsWith(suffix));
}

/**
 * Canonical form used to decide whether a URL was "seen": scheme, host, port, path and query must match.
 * The query is part of the key on purpose: a URL the model assembled itself can smuggle data in it.
 */
export function urlKey(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
  } catch {
    return undefined;
  }
}

/** Finds http(s) URLs in free text (user messages, search results). Returns `urlKey` forms. */
export function extractUrlKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`)\]}]+/gi)) {
    const key = urlKey(match[0].replace(/[.,;:!?]+$/, ""));
    if (key !== undefined) keys.add(key);
  }
  return [...keys];
}

export function describeUrl(raw: string, seenKeys?: ReadonlySet<string>): UrlInfo | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const key = urlKey(raw);
  const host = url.hostname.toLowerCase();
  return {
    href: url.href,
    scheme: url.protocol.replace(/:$/, ""),
    host,
    privateAddress: isPrivateHost(host),
    seen: key !== undefined && (seenKeys?.has(key) ?? false),
  };
}

// ---------------------------------------------------------------------------------------------
// Tool classification
// ---------------------------------------------------------------------------------------------

export type ToolClass =
  /** Built-in read tools and extension tools that declare themselves read-only. */
  | "readOnly"
  /** `edit` and `write`. */
  | "edit"
  /** `bash` and `powershell`. */
  | "shell"
  /** MCP tool whose server declares `readOnlyHint`. */
  | "mcpReadOnly"
  /** Any other MCP tool. */
  | "mcpOther"
  | "webSearch"
  | "webFetch"
  /** `codemode` and `tool_search`: they only issue other calls, which are gated one by one. */
  | "orchestrator"
  /** Extension tools and anything unrecognized. */
  | "unknown";

/** MCP tool annotations as reported by `pi.getAllTools()`. They are hints and are not verified. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const ORCHESTRATOR_TOOLS = new Set(["codemode", "tool_search"]);
export const WEB_SEARCH_TOOL = "web_search";
export const WEB_FETCH_TOOL = "web_fetch";

function hintedReadOnly(annotations: ToolAnnotations | undefined): boolean {
  return annotations?.readOnlyHint === true && annotations.destructiveHint !== true;
}

/**
 * Splits `mcp__<server>__<tool>`. Best effort: Pi replaces unusual characters with `_`, so a server
 * name that itself contains `__` cannot be recovered from the tool name. Prefer the tool list sent
 * by the bridge when it is available.
 */
export function parseMcpToolName(toolName: string): { server: string; tool: string } | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const rest = toolName.slice(5);
  const sep = rest.indexOf("__");
  if (sep <= 0 || sep + 2 >= rest.length) return undefined;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}

export function classifyTool(toolName: string, annotations?: ToolAnnotations): ToolClass {
  if (READ_ONLY_TOOLS.has(toolName)) return "readOnly";
  if (EDIT_TOOLS.has(toolName)) return "edit";
  if (SHELL_TOOLS.has(toolName)) return "shell";
  if (ORCHESTRATOR_TOOLS.has(toolName)) return "orchestrator";
  if (toolName === WEB_SEARCH_TOOL) return "webSearch";
  if (toolName === WEB_FETCH_TOOL) return "webFetch";
  // Missing hints take the MCP defaults: not read-only.
  if (toolName.startsWith("mcp__")) return hintedReadOnly(annotations) ? "mcpReadOnly" : "mcpOther";
  return hintedReadOnly(annotations) ? "readOnly" : "unknown";
}

/** Rendering category for a tool name. */
export function toolKindOf(toolName: string): ToolKind {
  switch (toolName) {
    case "read":
    case "edit":
    case "write":
    case "grep":
    case "find":
    case "ls":
    case "bash":
    case "codemode":
      return toolName;
    case "powershell":
      return "bash";
    case "tool_search":
      return "toolSearch";
    case WEB_SEARCH_TOOL:
      return "webSearch";
    case WEB_FETCH_TOOL:
      return "webFetch";
    default:
      return toolName.startsWith("mcp__") ? "mcp" : "other";
  }
}

// ---------------------------------------------------------------------------------------------
// Shell command analysis
// ---------------------------------------------------------------------------------------------

export interface BashAnalysis {
  /** The simple commands, trimmed, in order. Separators: `;` `&&` `||` `|` `|&` `&` and newlines. */
  segments: string[];
  /** `$(…)`, backticks or process substitution, outside single quotes. */
  hasSubstitution: boolean;
  /** Reads from or writes to a file. `2>&1`-style duplications and `/dev/null` targets do not count. */
  hasRedirection: boolean;
  /** A command is sent to the background with `&`. */
  hasBackground: boolean;
  /** Subshell `( … )` or brace group `{ …; }`. */
  hasGrouping: boolean;
  /** A quote is never closed. */
  unbalanced: boolean;
  /** Rules must not auto-approve this command: it cannot be judged segment by segment. */
  alwaysAsk: boolean;
}

const REDIRECT_OPERATOR = /^(&>>|&>|>>|>\||>&|<<<|<<-?|<&|<>|>|<)/;
const WORD_END = "(?=$|[\\s;|&()<>])";
const DEV_NULL_TARGET = new RegExp(`^[ \\t]*/dev/null${WORD_END}`);
const FD_TARGET = new RegExp(`^(?:\\d+|-)${WORD_END}`);

/**
 * Splits a shell command line into simple commands and reports constructs that make a
 * segment-by-segment judgement unreliable. Understands quotes, escapes and comments; it is not a
 * full shell parser and errs on the side of `alwaysAsk`.
 */
export function splitBashCommand(command: string): BashAnalysis {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | "$'" | undefined;
  let hasSubstitution = false;
  let hasRedirection = false;
  let hasBackground = false;
  let hasGrouping = false;
  let wordStart = true;

  const flush = () => {
    const segment = current.trim();
    if (segment !== "") segments.push(segment);
    current = "";
    wordStart = true;
  };

  let i = 0;
  while (i < command.length) {
    const c = command.charAt(i);
    const next = command.charAt(i + 1);

    if (quote === "'") {
      current += c;
      if (c === "'") quote = undefined;
      i += 1;
      continue;
    }
    if (quote === "$'" || quote === '"') {
      if (c === "\\" && next !== "") {
        current += c + next;
        i += 2;
        continue;
      }
      if (quote === '"' && (c === "`" || (c === "$" && next === "("))) hasSubstitution = true;
      current += c;
      if (c === (quote === '"' ? '"' : "'")) quote = undefined;
      i += 1;
      continue;
    }

    if (c === "\\") {
      if (next === "\n") {
        i += 2; // line continuation
        continue;
      }
      current += c + next;
      wordStart = false;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      current += c;
      wordStart = false;
      i += 1;
      continue;
    }
    if (c === "$" && next === "'") {
      quote = "$'";
      current += "$'";
      wordStart = false;
      i += 2;
      continue;
    }
    if (c === "#" && wordStart) {
      while (i < command.length && command.charAt(i) !== "\n") i += 1; // comment
      continue;
    }
    if (c === "`" || (c === "$" && next === "(")) {
      hasSubstitution = true;
      current += c + (c === "$" ? next : "");
      wordStart = false;
      i += c === "$" ? 2 : 1;
      continue;
    }
    if ((c === "<" || c === ">") && next === "(") {
      hasSubstitution = true; // process substitution
      current += c + next;
      wordStart = false;
      i += 2;
      continue;
    }
    if (c === "\n" || c === ";") {
      flush();
      i += 1;
      continue;
    }
    if (c === "&" && next === "&") {
      flush();
      i += 2;
      continue;
    }
    if (c === "|") {
      flush();
      i += next === "|" || next === "&" ? 2 : 1;
      continue;
    }
    if (c === ">" || c === "<" || (c === "&" && next === ">")) {
      const rest = command.slice(i);
      const operator = REDIRECT_OPERATOR.exec(rest)?.[1] ?? c;
      const after = rest.slice(operator.length);
      const duplicatesFd = (operator === ">&" || operator === "<&") && FD_TARGET.test(after);
      const toDevNull = !operator.startsWith("<<") && operator !== "<>" && DEV_NULL_TARGET.test(after);
      if (!duplicatesFd && !toDevNull) hasRedirection = true;
      current += operator;
      wordStart = false;
      i += operator.length;
      continue;
    }
    if (c === "&") {
      hasBackground = true;
      flush();
      i += 1;
      continue;
    }
    if (c === "(" || c === ")") {
      hasGrouping = true;
    } else if (c === "{" && wordStart && (next === "" || /\s/.test(next))) {
      hasGrouping = true;
    }
    current += c;
    wordStart = /\s/.test(c);
    i += 1;
  }
  const unbalanced = quote !== undefined;
  flush();

  return {
    segments,
    hasSubstitution,
    hasRedirection,
    hasBackground,
    hasGrouping,
    unbalanced,
    alwaysAsk: hasSubstitution || hasRedirection || hasBackground || hasGrouping || unbalanced,
  };
}

// Read-only command allow-list for plan mode.
//
// Ported from `isSafeCommand` in Pi's plan-mode example extension
// (@earendil-works/pi-coding-agent, examples/extensions/plan-mode/utils.ts, MIT License,
// Copyright (c) Mario Zechner and contributors). Differences from upstream:
//   - applied to each simple command separately instead of to the whole line;
//   - output redirection is judged by `splitBashCommand` (so `2>/dev/null` and `2>&1` are fine);
//   - a few commands that can write or execute through options are tightened
//     (`find -exec/-delete`, `fd -x`, `curl -o/-d/-X POST`, `sort -o`, `awk system()`, bare `env` only,
//     `git remote add`, `git branch -m`).
const DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  /\brm\b/i,
  /\brmdir\b/i,
  /\bmv\b/i,
  /\bcp\b/i,
  /\bmkdir\b/i,
  /\btouch\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bchgrp\b/i,
  /\bln\b/i,
  /\btee\b/i,
  /\btruncate\b/i,
  /\bdd\b/i,
  /\bshred\b/i,
  /\bnpm\s+(install|uninstall|update|ci|link|publish)/i,
  /\byarn\s+(add|remove|install|publish)/i,
  /\bpnpm\s+(add|remove|install|publish)/i,
  /\bpip\s+(install|uninstall)/i,
  /\bapt(-get)?\s+(install|remove|purge|update|upgrade)/i,
  /\bbrew\s+(install|uninstall|upgrade)/i,
  /\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|branch\s+-[dD]|stash|cherry-pick|revert|tag|init|clone)/i,
  /\bsudo\b/i,
  /\bsu\b/i,
  /\bkill\b/i,
  /\bpkill\b/i,
  /\bkillall\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bsystemctl\s+(start|stop|restart|enable|disable)/i,
  /\bservice\s+\S+\s+(start|stop|restart)/i,
  /\b(vim?|nano|emacs|code|subl)\b/i,
  // Tightened beyond upstream:
  /\bfind\b.*\s-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)\b/i,
  /\bfd\b.*\s(-x|-X|--exec|--exec-batch)\b/,
  /\bcurl\b.*\s(-[a-zA-Z]*[oOTdF]\b|--output\b|--remote-name\b|--upload-file\b|--data\b|--data-\w+\b|--form\b)/,
  /\bcurl\b.*\s(-X|--request)\s*(POST|PUT|DELETE|PATCH)\b/i,
  /\bsort\b.*\s(-o|--output)\b/,
  /\btree\b.*\s-o\b/,
  /\bsystem\s*\(/,
  /\bgit\s+remote\s+(add|remove|rm|rename|set-url|set-head|prune|update)\b/i,
  /\bgit\s+branch\s+(-[mMcCuf]|--move|--copy|--delete|--force|--set-upstream-to|--unset-upstream)\b/,
  /\bgit\b.*\s--output\b/,
];

const SAFE_PATTERNS: readonly RegExp[] = [
  /^\s*cat\b/,
  /^\s*head\b/,
  /^\s*tail\b/,
  /^\s*less\b/,
  /^\s*more\b/,
  /^\s*grep\b/,
  /^\s*find\b/,
  /^\s*ls\b/,
  /^\s*pwd\b/,
  /^\s*echo\b/,
  /^\s*printf\b/,
  /^\s*wc\b/,
  /^\s*sort\b/,
  /^\s*uniq\b/,
  /^\s*diff\b/,
  /^\s*file\b/,
  /^\s*stat\b/,
  /^\s*du\b/,
  /^\s*df\b/,
  /^\s*tree\b/,
  /^\s*which\b/,
  /^\s*whereis\b/,
  /^\s*type\b/,
  /^\s*env\s*$/,
  /^\s*printenv\b/,
  /^\s*uname\b/,
  /^\s*whoami\b/,
  /^\s*id\b/,
  /^\s*date\b/,
  /^\s*cal\b/,
  /^\s*uptime\b/,
  /^\s*ps\b/,
  /^\s*top\b/,
  /^\s*htop\b/,
  /^\s*free\b/,
  /^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get)/i,
  /^\s*git\s+ls-/i,
  /^\s*npm\s+(list|ls|view|info|search|outdated|audit)/i,
  /^\s*yarn\s+(list|info|why|audit)/i,
  /^\s*(node|python3?|npm|pnpm|yarn|bun|deno|git|go|cargo|rustc|java|ruby|php|tsc|gcc|clang|make|cmake|docker|uv|pip3?)\s+--version\s*$/i,
  /^\s*curl\s/i,
  /^\s*wget\s+-O\s*-/i,
  /^\s*jq\b/,
  /^\s*sed\s+-n/i,
  /^\s*awk\b/,
  /^\s*rg\b/,
  /^\s*fd\b/,
  /^\s*bat\b/,
  /^\s*eza\b/,
];

function isReadOnlySegment(segment: string): boolean {
  return !DESTRUCTIVE_PATTERNS.some((p) => p.test(segment)) && SAFE_PATTERNS.some((p) => p.test(segment));
}

/** True when every simple command of the line is on the read-only allow-list. Used by plan mode. */
export function isReadOnlyBash(command: string): boolean {
  const analysis = splitBashCommand(command);
  if (analysis.segments.length === 0 || analysis.alwaysAsk) return false;
  return analysis.segments.every(isReadOnlySegment);
}

// ---------------------------------------------------------------------------------------------
// Requests, rules, policy, decisions
// ---------------------------------------------------------------------------------------------

export interface ApprovalRequest {
  toolCallId: ToolCallId;
  /** Set when another tool (for example a codemode script) issued this call. */
  parentToolCallId?: ToolCallId;
  toolName: string;
  /** Tool arguments exactly as the model sent them. */
  input: unknown;
  toolClass: ToolClass;
  annotations?: ToolAnnotations;
  /** `edit` / `write`: the file that would change. */
  path?: PathInfo;
  /** `bash` / `powershell`: the command line. */
  command?: string;
  shell?: "bash" | "powershell";
  /** `web_fetch`: the address. */
  url?: UrlInfo;
  /** MCP tools: where the call goes. */
  mcp?: { server: string; tool: string };
}

export interface RequestContext extends PathContext {
  annotations?: ToolAnnotations;
  /** `urlKey` forms of URLs seen in user messages and search results. */
  seenUrlKeys?: ReadonlySet<string>;
  /** Authoritative server/tool split for an MCP tool, when known. */
  mcp?: { server: string; tool: string };
}

function stringField(input: unknown, key: string): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/** Builds the request for a tool call from its raw arguments. */
export function createApprovalRequest(
  call: { toolCallId: ToolCallId; parentToolCallId?: ToolCallId; toolName: string; input: unknown },
  ctx: RequestContext,
): ApprovalRequest {
  const toolClass = classifyTool(call.toolName, ctx.annotations);
  const request: ApprovalRequest = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: call.input,
    toolClass,
  };
  if (call.parentToolCallId !== undefined) request.parentToolCallId = call.parentToolCallId;
  if (ctx.annotations !== undefined) request.annotations = ctx.annotations;
  if (toolClass === "edit") {
    const path = stringField(call.input, "path");
    if (path !== undefined && path !== "") request.path = describePath(path, ctx);
  } else if (toolClass === "shell") {
    const command = stringField(call.input, "command");
    if (command !== undefined) request.command = command;
    request.shell = call.toolName === "powershell" ? "powershell" : "bash";
  } else if (toolClass === "webFetch") {
    const url = stringField(call.input, "url");
    const info = url === undefined ? undefined : describeUrl(url, ctx.seenUrlKeys);
    if (info !== undefined) request.url = info;
  }
  const mcp = ctx.mcp ?? parseMcpToolName(call.toolName);
  if (mcp !== undefined && (toolClass === "mcpOther" || toolClass === "mcpReadOnly")) request.mcp = mcp;
  return request;
}

export type RuleScope = "session" | "workspace" | "user";
export type RuleEffect = "allow" | "deny";

export type RuleMatcher =
  /** Every call of one tool. */
  | { kind: "tool"; toolName: string }
  /** A shell command line (or simple command) that is exactly this text. */
  | { kind: "bashExact"; command: string }
  /** Simple commands that are this text, or this text followed by more arguments. */
  | { kind: "bashPrefix"; prefix: string }
  /** `edit` / `write` on files matching a glob (absolute, or relative to the workspace folder). */
  | { kind: "path"; glob: string; tools?: readonly ("edit" | "write")[] }
  | { kind: "mcpServer"; server: string }
  | { kind: "mcpTool"; server: string; tool: string }
  /** `web_fetch` on a host or any of its subdomains. */
  | { kind: "webDomain"; domain: string };

export interface ApprovalRule {
  id: string;
  scope: RuleScope;
  effect: RuleEffect;
  match: RuleMatcher;
  /** Epoch milliseconds. */
  createdAt?: number;
}

export interface ApprovalFlags {
  /** Plan mode lets read-only shell commands run. Default true. */
  planAllowsReadOnlyShell?: boolean;
  /** `web_search` runs without asking. Default true. */
  autoApproveWebSearch?: boolean;
  /**
   * `web_fetch` to local or private addresses: refuse, ask every time (in every mode), or treat like
   * any other address. Default "never".
   */
  localFetch?: "never" | "ask" | "always";
}

export interface ApprovalPolicy {
  mode: PermissionMode;
  rules: readonly ApprovalRule[];
  /** VS Code workspace trust. When false, nothing beyond read-only tools is ever auto-approved. */
  workspaceTrusted: boolean;
  flags?: ApprovalFlags;
}

export type DecisionAction = "allow" | "ask" | "deny";

export type DecisionCode =
  | "denyRule"
  | "readOnly"
  | "orchestrator"
  | "planMode"
  | "planReadOnlyShell"
  | "untrustedWorkspace"
  | "autoMode"
  | "allowRule"
  | "acceptEdits"
  | "protectedPath"
  | "outsideWorkspace"
  | "complexCommand"
  | "webSearch"
  | "urlSeen"
  | "urlUnseen"
  | "privateAddress"
  | "invalidRequest"
  | "default";

export interface Decision {
  action: DecisionAction;
  /** Why. Stable identifiers for logs, tests and UI hints. */
  code: DecisionCode;
  /** The rule that decided, when one did. */
  rule?: ApprovalRule;
  /** Every rule that contributed (several allow rules can cover the parts of one shell command). */
  rules?: readonly ApprovalRule[];
  /** For `deny`: the English text the model receives as the tool result. */
  modelReason?: string;
}

function commandMatches(matcher: RuleMatcher, text: string): boolean {
  const value = text.trim();
  if (matcher.kind === "bashExact") return value === matcher.command.trim();
  if (matcher.kind === "bashPrefix") {
    const prefix = matcher.prefix.trim();
    return prefix !== "" && (value === prefix || value.startsWith(`${prefix} `) || value.startsWith(`${prefix}\t`));
  }
  return false;
}

function domainMatches(domain: string, host: string): boolean {
  const d = domain.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
  const h = host.toLowerCase();
  return d !== "" && (h === d || h.endsWith(`.${d}`));
}

/**
 * Does the rule apply to the whole request?
 *
 * Shell matchers are asymmetric. A deny rule applies when the full line or any simple command
 * matches. An allow rule applies only when the line needs no closer look (`alwaysAsk` is false) and
 * the full line, or every simple command, matches. `decide()` additionally lets several allow rules
 * cover one line together.
 */
export function matchRule(rule: ApprovalRule, request: ApprovalRequest): boolean {
  const m = rule.match;
  switch (m.kind) {
    case "tool":
      return request.toolName === m.toolName;
    case "bashExact":
    case "bashPrefix": {
      if (request.toolClass !== "shell" || request.command === undefined) return false;
      const analysis = splitBashCommand(request.command);
      if (rule.effect === "deny") {
        return commandMatches(m, request.command) || analysis.segments.some((s) => commandMatches(m, s));
      }
      if (analysis.alwaysAsk || analysis.segments.length === 0) return false;
      if (m.kind === "bashExact" && commandMatches(m, request.command)) return true;
      return analysis.segments.every((s) => commandMatches(m, s));
    }
    case "path": {
      if (request.toolClass !== "edit" || request.path === undefined) return false;
      if (m.tools !== undefined && !m.tools.some((t) => t === request.toolName)) return false;
      // Deny rules match loosely (case-insensitive); allow rules only as strictly as the file system does.
      const caseInsensitive = rule.effect === "deny" || pathStyleOf(request.path.absolute) === "win32";
      return matchPathGlob(m.glob, request.path, caseInsensitive);
    }
    case "mcpServer":
      return request.mcp !== undefined && request.mcp.server === m.server;
    case "mcpTool":
      return request.mcp !== undefined && request.mcp.server === m.server && request.mcp.tool === m.tool;
    case "webDomain":
      return request.toolClass === "webFetch" && request.url !== undefined && domainMatches(m.domain, request.url.host);
  }
}

const SCOPE_ORDER: Record<RuleScope, number> = { session: 0, workspace: 1, user: 2 };

function allowRules(policy: ApprovalPolicy): ApprovalRule[] {
  return policy.rules
    .filter((r) => r.effect === "allow" && (r.scope !== "workspace" || policy.workspaceTrusted))
    .sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]);
}

/** Allow rules that together cover every simple command of a shell line, or undefined. */
function coverShellCommand(request: ApprovalRequest, rules: readonly ApprovalRule[]): ApprovalRule[] | undefined {
  if (request.command === undefined) return undefined;
  const whole = rules.find((r) => matchRule(r, request));
  if (whole) return [whole];
  const analysis = splitBashCommand(request.command);
  if (analysis.alwaysAsk || analysis.segments.length === 0) return undefined;
  const used: ApprovalRule[] = [];
  for (const segment of analysis.segments) {
    const rule = rules.find(
      (r) => (r.match.kind === "bashExact" || r.match.kind === "bashPrefix") && commandMatches(r.match, segment),
    );
    if (!rule) return undefined;
    if (!used.includes(rule)) used.push(rule);
  }
  return used;
}

function allow(code: DecisionCode, rules?: readonly ApprovalRule[]): Decision {
  const first = rules?.[0];
  return rules !== undefined && first !== undefined
    ? { action: "allow", code, rule: first, rules }
    : { action: "allow", code };
}

function ask(code: DecisionCode): Decision {
  return { action: "ask", code };
}

function deny(code: DecisionCode, modelReason: string, rule?: ApprovalRule): Decision {
  return rule ? { action: "deny", code, modelReason, rule, rules: [rule] } : { action: "deny", code, modelReason };
}

/** Decides one tool call. Pure: the same request and policy always give the same decision. */
export function decide(request: ApprovalRequest, policy: ApprovalPolicy): Decision {
  const cls = request.toolClass;
  const flags = policy.flags ?? {};

  // 1. Deny rules win in every mode.
  const denyRule = policy.rules.find((r) => r.effect === "deny" && matchRule(r, request));
  if (denyRule) return deny("denyRule", denyRuleReason(request), denyRule);

  // Calls that cannot change anything are never held back.
  if (cls === "readOnly" || cls === "mcpReadOnly") return allow("readOnly");
  if (cls === "orchestrator") return allow("orchestrator");

  // web_fetch sanity: only http(s), and local addresses follow their own switch in every mode.
  if (cls === "webFetch") {
    if (request.url === undefined || (request.url.scheme !== "http" && request.url.scheme !== "https")) {
      return deny("invalidRequest", DENY_TEXT.invalidUrl);
    }
    if (request.url.privateAddress) {
      const local = flags.localFetch ?? "never";
      if (local === "never") return deny("privateAddress", DENY_TEXT.privateAddress);
      if (local === "ask") return ask("privateAddress");
    }
  }

  // 2. Mode ceiling.
  if (policy.mode === "plan") {
    if (cls === "shell") {
      const readOnly =
        flags.planAllowsReadOnlyShell !== false &&
        request.shell !== "powershell" &&
        request.command !== undefined &&
        isReadOnlyBash(request.command);
      if (!readOnly) return deny("planMode", planModeReason(request));
      return policy.workspaceTrusted ? allow("planReadOnlyShell") : ask("untrustedWorkspace");
    }
    if (cls === "edit" || cls === "mcpOther" || cls === "unknown") return deny("planMode", planModeReason(request));
  }
  if (!policy.workspaceTrusted) return ask("untrustedWorkspace");

  // 3. Allow rules and 4. mode defaults.
  if (policy.mode === "auto") return allow("autoMode");
  const rules = allowRules(policy);
  const matching = () => rules.filter((r) => matchRule(r, request));

  switch (cls) {
    case "webSearch": {
      if (flags.autoApproveWebSearch !== false) return allow("webSearch");
      const matched = matching();
      return matched.length > 0 ? allow("allowRule", matched) : ask("default");
    }
    case "webFetch": {
      if (request.url?.seen === true) return allow("urlSeen");
      const matched = matching();
      return matched.length > 0 ? allow("allowRule", matched) : ask("urlUnseen");
    }
    case "edit": {
      if (request.path?.isProtected === true) return ask("protectedPath");
      const matched = matching();
      if (matched.length > 0) return allow("allowRule", matched);
      if (policy.mode === "acceptEdits") {
        return request.path?.insideWorkspace === true ? allow("acceptEdits") : ask("outsideWorkspace");
      }
      return ask("default");
    }
    case "shell": {
      const covering = coverShellCommand(request, rules);
      if (covering !== undefined) return allow("allowRule", covering);
      const complex = request.command !== undefined && splitBashCommand(request.command).alwaysAsk;
      return ask(complex ? "complexCommand" : "default");
    }
    default: {
      const matched = matching();
      return matched.length > 0 ? allow("allowRule", matched) : ask("default");
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Model-facing refusal texts (English only: the model reads these, not the user)
// ---------------------------------------------------------------------------------------------

const DENY_TEXT = {
  invalidUrl: "Blocked: web_fetch only accepts http and https URLs.",
  privateAddress: "Blocked: web_fetch cannot reach local or private network addresses.",
  cancelled: "The approval request was cancelled, so this tool call did not run.",
  unavailable: "Approval could not be obtained (the editor did not answer), so this tool call did not run.",
} as const;

const MAX_FEEDBACK_CHARS = 2000;

function noun(request: Pick<ApprovalRequest, "toolClass">): string {
  switch (request.toolClass) {
    case "edit":
      return "edit";
    case "shell":
      return "command";
    case "webSearch":
    case "webFetch":
      return "web request";
    default:
      return "tool call";
  }
}

/** Tool result for a call the user rejected. Optional feedback is passed on verbatim (length-capped). */
export function userRejectedReason(request: Pick<ApprovalRequest, "toolClass">, feedback?: string): string {
  const base = `The user rejected this ${noun(request)}.`;
  const text = feedback?.trim() ?? "";
  if (text === "") return base;
  const capped = text.length > MAX_FEEDBACK_CHARS ? `${text.slice(0, MAX_FEEDBACK_CHARS)}…` : text;
  return `${base} User feedback: ${capped}`;
}

/** Tool result for a call refused because plan mode is read-only. */
export function planModeReason(request: Pick<ApprovalRequest, "toolClass">): string {
  switch (request.toolClass) {
    case "edit":
      return "Plan mode is active: files cannot be changed. Describe the change in your plan instead.";
    case "shell":
      return "Plan mode is active: only read-only shell commands can run. Describe this command in your plan instead.";
    default:
      return "Plan mode is active: this tool is not available. Describe this step in your plan instead.";
  }
}

/** Tool result for a call blocked by a deny rule. */
export function denyRuleReason(request: Pick<ApprovalRequest, "toolClass">): string {
  return `This ${noun(request)} is blocked by a rule the user set. Do not retry it; continue without it or ask the user.`;
}

/** Tool result when the approval dialog was dismissed, the run was aborted, or the host was unreachable. */
export function noDecisionReason(cause: "cancelled" | "unavailable"): string {
  return DENY_TEXT[cause];
}

// ---------------------------------------------------------------------------------------------
// Rule suggestions ("allow for this session")
// ---------------------------------------------------------------------------------------------

export type RuleLabelKey =
  | "rule.tool"
  | "rule.bashExact"
  | "rule.bashPrefix"
  | "rule.path"
  | "rule.mcpServer"
  | "rule.mcpTool"
  | "rule.webDomain";

/** What a rule covers, as data: the UI localizes `key` with `params`; `text` is the English fallback. */
export interface RuleDescription {
  key: RuleLabelKey;
  params: Record<string, string>;
  text: string;
}

export interface RuleSuggestion {
  match: RuleMatcher;
  label: RuleDescription;
}

export function describeMatcher(match: RuleMatcher): RuleDescription {
  switch (match.kind) {
    case "tool":
      return { key: "rule.tool", params: { tool: match.toolName }, text: `every call of ${match.toolName}` };
    case "bashExact":
      return { key: "rule.bashExact", params: { command: match.command }, text: `the command: ${match.command}` };
    case "bashPrefix":
      return {
        key: "rule.bashPrefix",
        params: { prefix: match.prefix },
        text: `commands starting with: ${match.prefix}`,
      };
    case "path":
      return { key: "rule.path", params: { glob: match.glob }, text: `edits to ${match.glob}` };
    case "mcpServer":
      return {
        key: "rule.mcpServer",
        params: { server: match.server },
        text: `all tools of MCP server ${match.server}`,
      };
    case "mcpTool":
      return {
        key: "rule.mcpTool",
        params: { server: match.server, tool: match.tool },
        text: `MCP tool ${match.server} › ${match.tool}`,
      };
    case "webDomain":
      return { key: "rule.webDomain", params: { domain: match.domain }, text: `fetching pages from ${match.domain}` };
  }
}

/** CLIs whose first argument is a subcommand; `<cli> <subcommand>` is offered as a prefix rule. */
const SUBCOMMAND_CLIS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "git",
  "cargo",
  "go",
  "make",
  "just",
  "uv",
  "poetry",
  "dotnet",
  "gradle",
  "mvn",
  "deno",
  "docker",
  "kubectl",
  "swift",
]);
/** Runners that are safe to allow with any arguments. */
const WHOLE_CLI_PREFIXES = new Set(["pytest", "vitest", "jest", "tsc", "eslint", "ruff", "mypy", "phpunit", "rspec"]);
/** Subcommands for which a standing prefix rule would be too broad. */
const NO_PREFIX_SUBCOMMANDS = new Set([
  "git push",
  "git reset",
  "git clean",
  "git checkout",
  "git restore",
  "git rebase",
  "git rm",
  "npm publish",
  "npm exec",
  "pnpm publish",
  "pnpm exec",
  "pnpm dlx",
  "yarn publish",
  "yarn dlx",
  "bun publish",
  "bun x",
  "cargo publish",
  "docker run",
  "docker exec",
  "docker rm",
  "kubectl delete",
  "kubectl apply",
  "kubectl exec",
  "uv run",
  "deno run",
  "go run",
]);
const PLAIN_WORD = /^[A-Za-z][\w:.-]*$/;

function suggestBashPrefix(segment: string): string | undefined {
  const tokens = segment.split(/\s+/);
  const cli = tokens[0];
  const sub = tokens[1];
  if (cli === undefined) return undefined;
  if (WHOLE_CLI_PREFIXES.has(cli)) return cli;
  if (!SUBCOMMAND_CLIS.has(cli) || sub === undefined || !PLAIN_WORD.test(sub)) return undefined;
  if (NO_PREFIX_SUBCOMMANDS.has(`${cli} ${sub}`)) return undefined;
  const script = tokens[2];
  if (sub === "run" && (cli === "npm" || cli === "pnpm" || cli === "yarn" || cli === "bun")) {
    return script !== undefined && PLAIN_WORD.test(script) ? `${cli} run ${script}` : undefined;
  }
  return `${cli} ${sub}`;
}

/**
 * Rules the UI can offer next to "allow once", most specific first. Empty when a standing rule would
 * be inappropriate: read-only calls (never asked), protected paths, local addresses, shell lines that
 * need a closer look, plan mode, untrusted workspaces.
 */
export function suggestRules(
  request: ApprovalRequest,
  policy?: Pick<ApprovalPolicy, "mode" | "workspaceTrusted">,
): RuleSuggestion[] {
  if (policy !== undefined && (!policy.workspaceTrusted || policy.mode === "plan")) return [];
  const matchers: RuleMatcher[] = [];
  switch (request.toolClass) {
    case "edit": {
      const path = request.path;
      if (path === undefined || path.isProtected) break;
      const target =
        path.workspaceRelative !== undefined && path.workspaceRelative !== "" ? path.workspaceRelative : path.absolute;
      const slash = target.lastIndexOf("/");
      const dir = slash > 0 ? target.slice(0, slash) : slash === 0 ? "" : undefined;
      // Root-level files get `*` (that folder only) rather than a grant for the whole tree.
      matchers.push({ kind: "path", glob: dir === undefined ? "*" : `${escapeGlob(dir)}/**` });
      matchers.push({ kind: "path", glob: escapeGlob(target) });
      break;
    }
    case "shell": {
      if (request.command === undefined) break;
      const analysis = splitBashCommand(request.command);
      if (analysis.alwaysAsk || analysis.segments.length === 0) break;
      matchers.push({ kind: "bashExact", command: request.command.trim() });
      const only = analysis.segments[0];
      if (analysis.segments.length === 1 && only !== undefined && request.shell !== "powershell") {
        const prefix = suggestBashPrefix(only);
        if (prefix !== undefined) matchers.push({ kind: "bashPrefix", prefix });
      }
      break;
    }
    case "mcpOther":
      if (request.mcp !== undefined) {
        matchers.push({ kind: "mcpTool", server: request.mcp.server, tool: request.mcp.tool });
        matchers.push({ kind: "mcpServer", server: request.mcp.server });
      } else {
        matchers.push({ kind: "tool", toolName: request.toolName });
      }
      break;
    case "webFetch":
      if (request.url !== undefined && !request.url.privateAddress) {
        matchers.push({ kind: "webDomain", domain: request.url.host });
      }
      break;
    case "unknown":
    case "webSearch":
      matchers.push({ kind: "tool", toolName: request.toolName });
      break;
    default:
      break;
  }
  return matchers.map((match) => ({ match, label: describeMatcher(match) }));
}

/** Turns a suggestion (or any matcher) into a rule. */
export function toRule(
  match: RuleMatcher,
  options: { id: string; scope: RuleScope; effect?: RuleEffect; createdAt?: number },
): ApprovalRule {
  const rule: ApprovalRule = { id: options.id, scope: options.scope, effect: options.effect ?? "allow", match };
  if (options.createdAt !== undefined) rule.createdAt = options.createdAt;
  return rule;
}
