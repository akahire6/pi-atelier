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

import { hasHiddenCharacters, isUnusualSpace } from "@shared/hiddenChars";
import type { PermissionMode, ToolCallId, ToolKind } from "@shared/protocol/common";
import {
  expandShellGlob,
  type FsView,
  hasGlobCharacters,
  rgGlobRoot,
  type TreeFilter,
  treeReaches,
} from "@shared/treeScan";
import { foldName, type Matcher, pathGlobMatcher } from "@shared/wildcard";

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
 * on POSIX a backslash is an ordinary file-name character. On Windows, trailing dots and spaces of a
 * segment are dropped the way Win32 does (`.git./config` and `.git /config` are `.git/config`).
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
  for (const raw of rest.split("/")) {
    const part = style === "win32" && raw !== "." && raw !== ".." ? raw.replace(/[. ]+$/, "") : raw;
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

/**
 * A Windows network or device path: `\\host\share\…` (SMB, WebDAV `host@SSL@443`), `\\?\…`, `\\.\…`, which
 * normalize to `//host/share/…`, `//?/…`, `//./…`. Opening one can send the user's Windows credentials to the host
 * (security audit B-1). Normalized POSIX paths never start with `//`.
 */
export function isNetworkPath(absolute: string): boolean {
  return /^[\\/]{2}/.test(absolute);
}

function isDevicePath(absolute: string): boolean {
  return /^\/\/[?.]\//.test(normalizePath(absolute, "win32"));
}

/**
 * May the policy, or a preview, look at the disk at `absolute` before the user approves? Not at a network or device
 * path, unless it lies in a workspace folder that is itself on that share (the user opened it).
 */
export function mayTouchDisk(absolute: string, ctx: Pick<PathContext, "workspaceFolders">): boolean {
  if (!isNetworkPath(absolute)) return true;
  if (isDevicePath(absolute)) return false;
  const path = normalizePath(absolute, "win32");
  return ctx.workspaceFolders.some(
    (folder) => isNetworkPath(folder) && isPathInside(normalizePath(folder, "win32"), path, "win32"),
  );
}

/** A network or device path the user did not open as a workspace folder: refused (audit B-1). */
function remotePath(info: PathInfo | undefined, ctx: Pick<PathContext, "workspaceFolders">): boolean {
  return info !== undefined && isNetworkPath(info.absolute) && !mayTouchDisk(info.absolute, ctx);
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
  return normalizePath(joinedToolPath(rawPath, cwd, home), pathStyleOf(cwd));
}

/** `resolveToolPath` before `.` and `..` are resolved: absolute, as the kernel would walk it. */
function joinedToolPath(rawPath: string, cwd: string, home: string): string {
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
    return p;
  }
  return `${cwd}/${p}`;
}

/** Most `..` a path may take after a name before where it leads counts as unknown. */
const PHYSICAL_DOTDOT_LIMIT = 64;

/**
 * Where a path leads when `..` is taken the way the kernel takes it: after the links before it (`lnk/../x` is next
 * to where `lnk` really points, not next to `lnk`). Undefined when the path has no `..` after a name; null when it
 * cannot be told (a part before a `..` that cannot be resolved, or more `..` than `PHYSICAL_DOTDOT_LIMIT`).
 */
function physicalPath(
  joined: string,
  realPath: (p: string) => string | undefined,
  style: PathStyle,
): string | null | undefined {
  let path = style === "win32" ? joined.replace(/\\/g, "/") : joined;
  if (!/(^|\/)\.\.(\/|$)/.test(path)) return undefined;
  for (let guard = 0; guard < PHYSICAL_DOTDOT_LIMIT; guard++) {
    const segments = path.split("/");
    const at = segments.findIndex((segment, k) => k > 0 && segment === "..");
    if (at < 0) return normalizePath(path, style);
    const head = normalizePath(segments.slice(0, at).join("/") || "/", style);
    const real = realPath(head);
    if (real === undefined) return null;
    path = [normalizePath(`${normalizePath(real, style)}/..`, style), ...segments.slice(at + 1)].join("/");
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Globs (`*` within a path segment, `**` across segments, `?` one character, `\` escapes)
// ---------------------------------------------------------------------------------------------

/** Escapes glob metacharacters so a literal path can be used as a glob. */
export function escapeGlob(literal: string): string {
  return literal.replace(/[\\*?]/g, "\\$&");
}

/**
 * Compiles a glob (forward slashes; `**` then `/` also matches zero folders, `**` anything, `*` and `?` within a
 * segment, `\\x` a literal). Matched without backtracking (security audit 2026-12-03, R-1).
 */
export function compileGlob(glob: string, options: { caseInsensitive?: boolean } = {}): Matcher {
  return pathGlobMatcher(glob, options);
}

export interface PathInfo {
  /** Absolute, normalized, forward slashes. */
  absolute: string;
  insideWorkspace: boolean;
  /** Path relative to the innermost workspace folder that contains it (forward slashes). */
  workspaceRelative?: string;
  /**
   * Never auto-approved in `ask` / `acceptEdits` / `plan`. For a change: matches an always-confirm glob (`.git`,
   * `.env`, …). For a read: matches a secret glob (`~/.ssh`, `*.pem`, …). On Windows also an 8.3 short name
   * (`GIT~1`) or a stream name (`a:b`), which the text cannot be compared reliably for.
   */
  isProtected: boolean;
  /**
   * A recursive search of this folder (`grep -r`, `rg`, `git grep`, the `grep` tool) reads a secret file below it
   * ("secret"), or the folder holds too much to tell ("unknown"). Either makes the path protected (audit A-7).
   */
  searchReach?: "secret" | "unknown";
  /** A Windows network or device path outside the workspace folders: never touched, refused (audit B-1). */
  remote?: boolean;
  /**
   * Where the path really leads cannot be told: `realPath` failed for another reason than a missing name (a link
   * loop, a dangling link, a path too long or unreadable), or the path takes too many `..` after links. Such a path is
   * judged protected, so it asks.
   */
  unresolved?: boolean;
}

/** What a tool does with a path: a change is held to the protected globs, a read to the secret globs. */
export type PathAccess = "read" | "write";

export interface PathContext {
  /** Working directory of the Pi session. */
  cwd: string;
  /** Home directory, for `~` expansion. */
  home: string;
  /** Absolute paths of the workspace folders. Usually contains `cwd`. */
  workspaceFolders: readonly string[];
  /**
   * Extra folders that count as inside the workspace for **reads only** (`read`, `grep`, `find`, `ls`): Pi's own
   * skills, prompt templates, themes and bundled docs, which Pi reads as part of normal work. Writes there are judged
   * as outside the workspace, and secret globs still apply (for example `~/.pi/agent/auth.json`).
   */
  readRoots?: readonly string[];
  /** Always-confirm globs for changes. Defaults to `DEFAULT_PROTECTED_GLOBS`. */
  protectedGlobs?: readonly string[];
  /** Always-confirm globs for reads. Defaults to `DEFAULT_SECRET_GLOBS`. */
  secretGlobs?: readonly string[];
  /**
   * Resolves symbolic links: the real path of an absolute path (for a path that does not exist yet, the real path
   * of its nearest existing parent plus the rest), or undefined when where it leads cannot be told (the path is then
   * judged unresolved, `PathInfo.unresolved`). Without it only the text of a path is judged.
   */
  realPath?: (absolute: string) => string | undefined;
  /**
   * Reads folders, for judgements that depend on what is on disk: what a shell glob expands to, whether a recursive
   * search reaches a secret file, whether a path is a folder, which file Pi's `read` picks among name variants.
   * Without it those cases are not auto-approved.
   */
  fs?: FsView;
  /**
   * Pi's own working directory as the system reports it (`process.cwd()`, links resolved): ripgrep, which Pi runs for
   * the `grep` tool, matches a glob that holds a `/` against paths relative to it. Defaults to the real path of `cwd`;
   * without either, such a glob makes the search unknown.
   */
  processCwd?: string;
}

/** Files that hold credentials. Reading them asks (`read`, `grep`, `find`, `ls`, plan-mode shell); so does changing them. */
export const DEFAULT_SECRET_GLOBS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  "**/.envrc",
  "**/.ssh/**",
  "**/.gnupg/**",
  "**/.aws/**",
  "**/.azure/**",
  "**/.kube/**",
  "**/.docker/config.json",
  "**/.config/gh/**",
  "**/.config/hub",
  "**/.config/gcloud/**",
  "**/.config/git/credentials",
  "**/.git-credentials",
  "**/.npmrc",
  "**/.yarnrc.yml",
  "**/.pypirc",
  "**/.netrc",
  "**/_netrc",
  "**/.cargo/credentials*",
  "**/.terraform.d/credentials*",
  "**/.vault-token",
  "**/.password-store/**",
  "**/.pi/agent/auth.json",
  "**/.pi/agent/models.json",
  "**/.pi/agent/mcp.json",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/id_rsa*",
  "**/id_dsa*",
  "**/id_ecdsa*",
  "**/id_ed25519*",
  // Cloud, database and tool credentials (security audit A-7).
  "**/credentials.json",
  "**/.credentials.json",
  "**/client_secret*.json",
  "**/*service-account*.json",
  "**/*service_account*.json",
  "**/serviceAccountKey*.json",
  "**/*sa-key*.json",
  "**/*sa_key*.json",
  "**/*.tfstate",
  "**/*.tfstate.*",
  "**/*.tfvars",
  "**/*.tfvars.json",
  "**/.terraformrc",
  "**/terraform.rc",
  "**/.pgpass",
  "**/.my.cnf",
  "**/.mylogin.cnf",
  "**/*.ppk",
  "**/*.jks",
  "**/*.keystore",
  "**/*.kdbx",
  "**/*.kdb",
  "**/.htpasswd",
  "**/.boto",
  "**/.s3cfg",
  "**/.dockercfg",
  "**/.codex/auth.json",
  // More credential files (security audit 2026-12-08): tokens in a remote URL or an `extraheader` of git's config,
  // Wrangler's local variables, App Store Connect keys, Composer and other tools' `auth.json`, framework secrets.
  "**/.git/config",
  "**/.dev.vars",
  "**/.dev.vars.*",
  "**/*.p8",
  "**/auth.json",
  "**/secrets.json",
  "**/secrets.yml",
  "**/secrets.yaml",
  "**/secrets.toml",
  "**/.env-*",
  "**/.config/github-copilot/**",
  "**/.gemini/oauth_creds.json",
  "**/.gemini/google_accounts.json",
  "**/.config/op/**",
  "**/.config/rclone/rclone.conf",
  // Shell and REPL histories hold pasted tokens.
  "**/.bash_history",
  "**/.zsh_history",
  "**/.sh_history",
  "**/.histfile",
  "**/.python_history",
  "**/.node_repl_history",
  "**/.psql_history",
  "**/.mysql_history",
  "**/.sqlite_history",
  "**/.local/share/fish/fish_history",
  // OS and VS Code secret stores.
  "**/Library/Keychains/**",
  "**/.local/share/keyrings/**",
  "**/AppData/Roaming/Microsoft/Credentials/**",
  "**/AppData/Local/Microsoft/Credentials/**",
  "**/AppData/Roaming/Microsoft/Protect/**",
  "**/User/globalStorage/state.vscdb*",
  // Other processes' environments.
  "/proc/*/environ",
  "/proc/*/task/*/environ",
];

/** Files whose modification can execute code or leak credentials on its own (and every secret). */
export const DEFAULT_PROTECTED_GLOBS: readonly string[] = [
  "**/.git/**",
  "**/.pi/**",
  "**/.vscode/**",
  // What git reads besides its config: attribute drivers, submodules, hook folders (security audit A-3).
  "**/.gitattributes",
  "**/.gitmodules",
  "**/.husky/**",
  "**/.githooks/**",
  ...DEFAULT_SECRET_GLOBS,
];

const compiledGlobs = new Map<string, Matcher>();

/** `compileGlob`, remembered: every path is tested against the same few hundred globs. */
function cachedGlob(glob: string, caseInsensitive: boolean): Matcher {
  const key = `${caseInsensitive ? "i" : "s"}:${glob}`;
  let matcher = compiledGlobs.get(key);
  if (matcher === undefined) {
    if (compiledGlobs.size >= 4096) compiledGlobs.clear();
    matcher = compileGlob(glob, { caseInsensitive });
    compiledGlobs.set(key, matcher);
  }
  return matcher;
}

/** A glob matches when it matches the absolute path or the workspace-relative path. */
export function matchPathGlob(glob: string, info: PathInfo, caseInsensitive = false): boolean {
  const re = cachedGlob(glob, caseInsensitive);
  return re.test(info.absolute) || (info.workspaceRelative !== undefined && re.test(info.workspaceRelative));
}

const ASCII_ONLY = /^[\x20-\x7e]*$/;

/**
 * Does a glob match the path once both are folded (`foldName`), the way a case-insensitive file system compares
 * names? Only paths with a character outside printable ASCII need it: for the rest, case-insensitive matching is the
 * same (security review 2026-12-08).
 */
function matchesFolded(globs: readonly string[], info: PathInfo): boolean {
  const rel = info.workspaceRelative;
  if (ASCII_ONLY.test(info.absolute) && (rel === undefined || ASCII_ONLY.test(rel))) return false;
  const folded: PathInfo = {
    ...info,
    absolute: foldName(info.absolute),
    ...(rel !== undefined ? { workspaceRelative: foldName(rel) } : {}),
  };
  return globs.some((glob) => matchPathGlob(foldName(glob), folded, true));
}

/** Windows names that a text comparison cannot see through: 8.3 short names (`GIT~1`) and streams (`a:b`). */
function ambiguousWindowsName(path: string): boolean {
  return path.split("/").some((segment) => /~\d/.test(segment) || segment.includes(":"));
}

function describeAbsolute(absolute: string, ctx: PathContext, access: PathAccess): PathInfo {
  const style = pathStyleOf(ctx.cwd);
  let workspaceRelative: string | undefined;
  for (const folder of ctx.workspaceFolders) {
    const rel = relativePath(folder, absolute, style);
    if (rel !== undefined && (workspaceRelative === undefined || rel.length < workspaceRelative.length)) {
      workspaceRelative = rel;
    }
  }
  let inReadRoot = false;
  if (workspaceRelative === undefined && access === "read") {
    inReadRoot = (ctx.readRoots ?? []).some((root) => relativePath(root, absolute, style) !== undefined);
  }
  const info: PathInfo = {
    absolute,
    insideWorkspace: workspaceRelative !== undefined || inReadRoot,
    isProtected: false,
  };
  if (workspaceRelative !== undefined) info.workspaceRelative = workspaceRelative;
  const globs =
    access === "read" ? (ctx.secretGlobs ?? DEFAULT_SECRET_GLOBS) : (ctx.protectedGlobs ?? DEFAULT_PROTECTED_GLOBS);
  // Case-insensitive on purpose: `.GIT/config` is `.git/config` on macOS and Windows. Those file systems fold more
  // than ASCII case (a long s is an `s`), so a name outside ASCII is compared folded as well.
  info.isProtected = globs.some((glob) => matchPathGlob(glob, info, true)) || matchesFolded(globs, info);
  if (style === "win32") {
    const tail = workspaceRelative ?? absolute.replace(/^[A-Za-z]:/, "").replace(/^\/\/[^/]+\/[^/]+/, "");
    if (ambiguousWindowsName(tail)) info.isProtected = true;
  }
  return info;
}

/** Describes a tool's path argument from its text alone (symbolic links are not followed). */
export function describePath(rawPath: string, ctx: PathContext, access: PathAccess = "write"): PathInfo {
  return describeAbsolute(resolveToolPath(rawPath, ctx.cwd, ctx.home), ctx, access);
}

/** The text view and, when symbolic links make a difference, the real view of a path. */
export interface ResolvedPath {
  /** What decisions use: the real path when `ctx.realPath` is given, else the text path. */
  path: PathInfo;
  /** The path as written, set only when it differs from the real path in workspace membership or protection. */
  textPath?: PathInfo;
}

function sameFacts(a: PathInfo, b: PathInfo): boolean {
  return (
    a.insideWorkspace === b.insideWorkspace &&
    a.workspaceRelative === b.workspaceRelative &&
    a.isProtected === b.isProtected
  );
}

/**
 * Describes a path with symbolic links resolved (`ctx.realPath`): workspace membership, protection and path rules
 * then use the real path, also for the workspace folders themselves.
 */
export function resolvePathArgument(
  rawPath: string,
  ctx: PathContext,
  access: PathAccess,
  options: {
    /** `..` is taken after the links before it, the way the kernel walks a path a shell command names (audit A-6). */
    physical?: boolean;
  } = {},
): ResolvedPath {
  const absolute = resolveToolPath(rawPath, ctx.cwd, ctx.home);
  const physical =
    options.physical === true && ctx.realPath !== undefined && mayTouchDisk(absolute, ctx)
      ? physicalPath(joinedToolPath(rawPath, ctx.cwd, ctx.home), guardedRealPath(ctx), pathStyleOf(ctx.cwd))
      : undefined;
  return resolveAbsolute(absolute, ctx, access, physical);
}

/** `ctx.realPath` that never resolves a network path outside the workspace folders (it answers "unknown"). */
function guardedRealPath(ctx: PathContext): (p: string) => string | undefined {
  const realPath = ctx.realPath;
  return (p) => (realPath !== undefined && mayTouchDisk(p, ctx) ? realPath(p) : undefined);
}

/** `ctx.fs` that never reads at a network path outside the workspace folders (it answers "missing"). */
function guardedFs(ctx: PathContext): FsView | undefined {
  const fs = ctx.fs;
  if (fs === undefined) return undefined;
  return {
    kind: (p) => (mayTouchDisk(p, ctx) ? fs.kind(p) : undefined),
    list: (p) => (mayTouchDisk(p, ctx) ? fs.list(p) : undefined),
    readText: (p) => (mayTouchDisk(p, ctx) ? fs.readText(p) : undefined),
  };
}

/** `info`, judged protected because where it really leads cannot be told. */
function unresolvedPath(info: PathInfo): PathInfo {
  return { ...info, isProtected: true, unresolved: true };
}

function resolveAbsolute(
  absolute: string,
  ctx: PathContext,
  access: PathAccess,
  physical?: string | null,
): ResolvedPath {
  const text = describeAbsolute(absolute, ctx, access);
  if (remotePath(text, ctx)) text.remote = true;
  const realPath = ctx.realPath;
  // A network path is judged by its text: resolving it would reach the host (audit B-1).
  if (realPath === undefined || text.remote === true) return { path: text };
  // Where the path leads cannot be told, or it leads through `..` to a network path: never judged by its text alone.
  if (physical === null || (physical !== undefined && !mayTouchDisk(physical, ctx))) {
    return { path: unresolvedPath(text) };
  }
  const style = pathStyleOf(ctx.cwd);
  const real = realPath(physical ?? text.absolute);
  if (real === undefined) return { path: unresolvedPath(text) };
  const realAbsolute = normalizePath(real, style);
  const folders = ctx.workspaceFolders.map((folder) => normalizePath(realPath(folder) ?? folder, style));
  const resolved = describeAbsolute(realAbsolute, { ...ctx, workspaceFolders: folders }, access);
  // A protected name stays protected through a link: writing `.git/hooks/x` changes what git runs, wherever
  // `.git/hooks` really is.
  if (text.isProtected) resolved.isProtected = true;
  return sameFacts(text, resolved) ? { path: resolved } : { path: resolved, textPath: text };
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

/**
 * `urlKey` forms of the result URLs in a `web_search` result's structured `details` (`{ kind: "web_search", query,
 * results: [{ url }] }`). Only these count as "seen": the result *text* repeats the query, which the model wrote, so
 * URLs found in it could carry anything the model read (S1). A result URL that appears in the query itself is
 * skipped for the same reason.
 */
export function searchResultUrlKeys(details: unknown): string[] {
  if (details === null || typeof details !== "object") return [];
  const d = details as { kind?: unknown; query?: unknown; results?: unknown };
  if (d.kind !== "web_search" || !Array.isArray(d.results)) return [];
  const fromQuery = new Set(typeof d.query === "string" ? extractUrlKeys(d.query) : []);
  const keys = new Set<string>();
  for (const result of d.results) {
    const url = result !== null && typeof result === "object" ? (result as { url?: unknown }).url : undefined;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) continue;
    const key = urlKey(url);
    if (key !== undefined && !fromQuery.has(key)) keys.add(key);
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

/** Built-in tools that read files; their path decides whether they ask (`readToolPath`). */
export const READ_PATH_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);
const READ_ONLY_TOOLS = new Set([...READ_PATH_TOOLS, "list_mcp_resources", "list_mcp_resource_templates"]);
export const LIST_MCP_RESOURCES_TOOL = "list_mcp_resources";
/**
 * Sends a URI to an MCP server, which may read anything with it (`file:///…` on a file server). Not a plain read:
 * judged like an MCP tool that says it only reads, and only a URI the server listed runs without asking (security
 * audit 2026-12-03, A-10).
 */
export const READ_MCP_RESOURCE_TOOL = "read_mcp_resource";

/** Key of a resource a server listed: server and URI. */
export function mcpResourceKey(server: string, uri: string): string {
  return `${server}\n${uri}`;
}

/**
 * The resources a `list_mcp_resources` result names: its text is Pi's JSON `{ resources: [{ server, uri }] }`.
 * Accepts the tool result (`{ content }`) or its content array. Nothing when the text is cut short or not JSON.
 */
export function listedResourceKeys(result: unknown): string[] {
  const content = Array.isArray(result) ? result : (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const keys: string[] = [];
  for (const part of content) {
    const text = (part as { type?: unknown; text?: unknown } | undefined)?.text;
    if (typeof text !== "string") continue;
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      continue;
    }
    const resources = (payload as { resources?: unknown } | undefined)?.resources;
    if (!Array.isArray(resources)) continue;
    for (const item of resources) {
      const server = (item as { server?: unknown }).server;
      const uri = (item as { uri?: unknown }).uri;
      if (typeof server === "string" && typeof uri === "string") keys.push(mcpResourceKey(server, uri));
    }
  }
  return keys;
}
const EDIT_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const ORCHESTRATOR_TOOLS = new Set(["codemode", "tool_search"]);
export const WEB_SEARCH_TOOL = "web_search";
export const WEB_FETCH_TOOL = "web_fetch";

/**
 * Built-in tools the bridge runs without asking in `readOnly` (only when Pi itself provides them). The path tools
 * only while their path stays inside the workspace folders and off the secret globs (`readStaysInScope`).
 */
export const BRIDGE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([...READ_ONLY_TOOLS, ...ORCHESTRATOR_TOOLS]);

/**
 * Read-only by its hints, as the bridge judges it too: `readOnlyHint: true`, not destructive, and
 * `openWorldHint: false` (MCP's default for a missing `openWorldHint` is "may reach an open world").
 */
function hintedReadOnly(annotations: ToolAnnotations | undefined): boolean {
  return (
    annotations?.readOnlyHint === true && annotations.destructiveHint !== true && annotations.openWorldHint === false
  );
}

/** The path a read tool works on; `grep`, `find` and `ls` default to the working directory. */
export function readToolPath(toolName: string, input: unknown): string | undefined {
  if (!READ_PATH_TOOLS.has(toolName)) return undefined;
  const path = stringField(input, "path");
  return path === undefined || path === "" ? "." : path;
}

/** Where reads may go without asking: the workspace folders, minus the secret globs. */
export type ReadScope = PathContext;

/**
 * True when a read tool's path stays inside the workspace folders and touches no secret, by its text and (when
 * `scope.realPath` is given) by its real path. False for tools that are not read tools.
 */
export function readStaysInScope(toolName: string, input: unknown, scope: ReadScope): boolean {
  const resolved = resolveReadTool(toolName, input, scope);
  if (resolved === undefined) return false;
  const { path, textPath } = resolved;
  return path.insideWorkspace && !path.isProtected && textPath?.isProtected !== true;
}

const NARROW_NO_BREAK_SPACE = String.fromCharCode(0x202f);
const RIGHT_SINGLE_QUOTE = String.fromCharCode(0x2019);

/**
 * The names Pi's `read` tries, in its order, when the path as written does not exist (Pi 1.x `resolveReadPath`):
 * a narrow no-break space before AM/PM, NFD, `’` for `'`, and NFD with `’`.
 */
function readNameVariants(absolute: string): string[] {
  const nfd = absolute.normalize("NFD");
  const variants = [
    absolute.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    nfd,
    absolute.replace(/'/g, RIGHT_SINGLE_QUOTE),
    nfd.replace(/'/g, RIGHT_SINGLE_QUOTE),
  ];
  return variants.filter((variant, k) => variant !== absolute && variants.indexOf(variant) === k);
}

function readRisk(r: ResolvedPath): number {
  if (r.path.isProtected || r.textPath?.isProtected === true) return 2;
  return r.path.insideWorkspace ? 0 : 1;
}

/** The built-in `grep` runs `rg --hidden [--glob <glob>]` (Pi 1.x `grep.js`): ignore files apply, hidden do not. */
function grepToolFilter(input: unknown): TreeFilter {
  const glob = stringField(input, "glob");
  return { hidden: true, gitignore: true, ...(glob !== undefined && glob !== "" ? { globs: [{ glob }] } : {}) };
}

/**
 * Where ripgrep runs, as it names it: Pi's working directory with links resolved (`getcwd`), for the `grep` tool and
 * for `rg` in Pi's shell alike. Undefined when it cannot be told (no `processCwd` and no real path; Windows).
 */
function rgWorkingDirectory(ctx: PathContext): string | undefined {
  const style = pathStyleOf(ctx.cwd);
  if (style === "win32") return undefined;
  const cwd = ctx.processCwd ?? guardedRealPath(ctx)(ctx.cwd);
  return cwd === undefined ? undefined : normalizePath(cwd, style);
}

/**
 * `filter` for a search root that ripgrep is given as `written` (absolute, or relative to the working directory, as
 * rg receives it): its globs that hold a `/` are matched against the path rg names relative to its own working
 * directory, not to the search root (security review 2026-12-08). Left unknown when that cannot be told.
 */
function withGlobRoot(filter: TreeFilter, written: string, ctx: PathContext): TreeFilter {
  if (filter.globs === undefined || filter.globs.length === 0) return filter;
  let rgArgument = written;
  if (written === "~" || written.startsWith("~/")) rgArgument = `${normalizePath(ctx.home)}${written.slice(1)}`;
  const root = rgGlobRoot(rgArgument, rgWorkingDirectory(ctx));
  return root === undefined ? filter : { ...filter, globRoot: root };
}

/**
 * Marks `info` protected when a recursive search of it (a folder) reads a secret file, or when that cannot be told:
 * no `ctx.fs`, or a folder too large to walk (security audit A-7). A file is judged by its own name.
 */
function markSearch(info: PathInfo, filter: TreeFilter, ctx: PathContext): void {
  const fs = guardedFs(ctx);
  let reach: PathInfo["searchReach"];
  if (fs === undefined || info.remote === true) reach = "unknown";
  else if (fs.kind(info.absolute) === "dir") {
    const found = treeReaches(info.absolute, filter, fs, (p) => describeAbsolute(p, ctx, "read").isProtected);
    reach = found === false ? undefined : found === true ? "secret" : "unknown";
  }
  if (reach !== undefined) {
    info.isProtected = true;
    info.searchReach = reach;
  }
}

/**
 * The path a built-in read tool works on, links followed. `read` takes the name variant Pi would open when the
 * written name does not exist (`docs'/x` may open `docs’/x`, audit A-6): with `ctx.fs` the one Pi picks, without
 * it the riskiest. `grep` on a folder searches it: a secret file below it protects the path (audit A-7).
 * Undefined for other tools.
 */
export function resolveReadTool(toolName: string, input: unknown, ctx: PathContext): ResolvedPath | undefined {
  const raw = readToolPath(toolName, input);
  if (raw === undefined) return undefined;
  let resolved = resolvePathArgument(raw, ctx, "read");
  if (toolName === "read") {
    const absolute = resolveToolPath(raw, ctx.cwd, ctx.home);
    const variants = readNameVariants(absolute);
    const fs = guardedFs(ctx);
    if (fs !== undefined) {
      const picked = fs.kind(absolute) === undefined ? variants.find((v) => fs.kind(v) !== undefined) : undefined;
      if (picked !== undefined) resolved = resolveAbsolute(picked, ctx, "read");
    } else {
      for (const variant of variants) {
        const candidate = resolveAbsolute(variant, ctx, "read");
        if (readRisk(candidate) > readRisk(resolved)) resolved = candidate;
      }
    }
  }
  if (toolName === "grep") {
    // Pi hands rg the absolute path it resolved (`resolveToCwd`), from its own working directory.
    const written = resolveToolPath(raw, ctx.cwd, ctx.home);
    markSearch(resolved.path, withGlobRoot(grepToolFilter(input), written, ctx), ctx);
  }
  return resolved;
}

/**
 * The paths of a read-only shell line, links followed and `..` taken the way the kernel takes it. Undefined when a
 * read cannot be judged after all: a folder where only files may be named (`diff d e`).
 */
function resolveShellReads(reads: readonly ShellRead[], ctx: PathContext): ResolvedPath[] | undefined {
  const fs = guardedFs(ctx);
  const out: ResolvedPath[] = [];
  // `cat a a a …`: each distinct read is resolved once (audit A-11).
  const seen = new Set<string>();
  for (const read of reads) {
    const key = JSON.stringify([read.path, read.tree ?? null, read.fileOnly === true]);
    if (seen.has(key)) continue;
    seen.add(key);
    const resolved = resolvePathArgument(read.path, ctx, "read", { physical: true });
    if (read.fileOnly === true && (fs === undefined || fs.kind(resolved.path.absolute) === "dir")) return undefined;
    if (read.tree !== undefined) markSearch(resolved.path, withGlobRoot(read.tree, read.path, ctx), ctx);
    out.push(resolved);
  }
  return out;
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
  if (toolName === READ_MCP_RESOURCE_TOOL) return "mcpReadOnly";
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
  /**
   * Holds a character a reader cannot see or that bash reads differently from how it looks: a control character
   * other than tab and newline (`\r`, `\v`, `\f`, …), a format character (bidirectional controls, zero-width
   * characters, the BOM), a line separator, or an unusual space (NBSP, U+3000, …) outside quotes. Bash splits words
   * on space, tab and newline only, so such a line is never judged by its look (security audit A-1, C-1).
   */
  hiddenCharacters: boolean;
  /**
   * A `${…}` that holds quotes, escapes, braces, expansions or command separators, or is never closed. Bash reads
   * `${…}` as one unit with its own nested quoting (`"${x:-'"'}"` is one word), which shells and versions handle
   * differently, so where such a word ends is not judged (security audit A-5).
   */
  complexExpansion: boolean;
  /** Rules must not auto-approve this command: it cannot be judged segment by segment. */
  alwaysAsk: boolean;
}

const REDIRECT_OPERATOR = /^(&>>|&>|>>|>\||>&|<<<|<<-?|<&|<>|>|<)/;
/** Bash's blanks: space and tab, and the newline that ends a command. Nothing else separates words. */
const BASH_BLANK = /[ \t\n]/;
const WORD_END = "(?=$|[ \\t\\n;|&()<>])";

/** `text` without leading and trailing bash blanks (`String.prototype.trim` also drops `\r`, NBSP, U+2028, …). */
function trimBlanks(text: string): string {
  return text.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
}
const DEV_NULL_TARGET = new RegExp(`^[ \\t]*/dev/null${WORD_END}`);
const FD_TARGET = new RegExp(`^(?:\\d+|-)${WORD_END}`);

/**
 * What may stand between `${` and `}` for the expansion to be read the same way by every bash: names, operators
 * (`:-`, `#`, `%`, `/`, `^`, `,`, `@`), blanks and plain characters. Not quotes, backslashes, braces, `$`, newlines
 * or the characters that separate commands, which bash takes as text there but a lexer would not.
 */
const PLAIN_EXPANSION_BODY = /^[^'"`\\${}\n;|&<>()]*$/;

/**
 * The end of `${…}` starting at `start` (the `$`), when its body is plain (`PLAIN_EXPANSION_BODY`); undefined when
 * it is not, or when the brace is never closed.
 */
function plainBraceExpansionEnd(text: string, start: number): number | undefined {
  const close = text.indexOf("}", start + 2);
  if (close < 0) return undefined;
  return PLAIN_EXPANSION_BODY.test(text.slice(start + 2, close)) ? close + 1 : undefined;
}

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
  let unusualSpace = false;
  let complexExpansion = false;
  let wordStart = true;

  /** `${…}` at `i`: taken whole when plain, else flagged (the rest of the line is still split as best it can). */
  const braceExpansion = (i: number): number => {
    const end = plainBraceExpansionEnd(command, i);
    if (end === undefined) {
      complexExpansion = true;
      current += "${";
      return i + 2;
    }
    current += command.slice(i, end);
    return end;
  };

  const flush = () => {
    const segment = trimBlanks(current);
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
      if (quote === '"' && (c === "`" || (c === "$" && (next === "(" || next === "[")))) hasSubstitution = true;
      if (quote === '"' && c === "$" && next === "{") {
        i = braceExpansion(i);
        continue;
      }
      current += c;
      if (c === (quote === '"' ? '"' : "'")) quote = undefined;
      i += 1;
      continue;
    }

    if (isUnusualSpace(c)) unusualSpace = true; // outside quotes: looks like a blank, is part of a word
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
    if (c === "$" && next === "{") {
      i = braceExpansion(i);
      wordStart = false;
      continue;
    }
    // `$[…]` is old-style arithmetic: bash reads it as one unit, like `$((…))`.
    if (c === "`" || (c === "$" && (next === "(" || next === "["))) {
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
    } else if (c === "{" && wordStart && (next === "" || BASH_BLANK.test(next))) {
      hasGrouping = true;
    }
    current += c;
    wordStart = BASH_BLANK.test(c);
    i += 1;
  }
  const unbalanced = quote !== undefined;
  flush();
  const hiddenCharacters = unusualSpace || hasHiddenCharacters(command);

  return {
    segments,
    hasSubstitution,
    hasRedirection,
    hasBackground,
    hasGrouping,
    unbalanced,
    hiddenCharacters,
    complexExpansion,
    alwaysAsk:
      hasSubstitution ||
      hasRedirection ||
      hasBackground ||
      hasGrouping ||
      unbalanced ||
      hiddenCharacters ||
      complexExpansion,
  };
}

// ---------------------------------------------------------------------------------------------
// Shell words and the commands a line runs
// ---------------------------------------------------------------------------------------------

export interface ShellWord {
  /** The word with quotes removed and escapes resolved. */
  value: string;
  /** Holds a parameter, arithmetic or command expansion outside single quotes: its value is not known. */
  dynamic: boolean;
  /** Holds unquoted glob characters (`*`, `?`, `[`). */
  glob: boolean;
  /** Holds unquoted braces (brace expansion). */
  brace: boolean;
  /** Starts with an unquoted `~` (tilde expansion). */
  tilde: boolean;
  /** `NAME=value` with an unquoted name: a variable assignment when it comes before the command. */
  assignment: boolean;
  /** A redirection operator (`2>`, `>&`, …) or its target. */
  redirect: boolean;
  /** A lone `(` or `)`. */
  paren: boolean;
}

const EXPANSION_START = /[A-Za-z0-9_{([@*#?$!-]/;

function plainWord(value = ""): ShellWord {
  return {
    value,
    dynamic: false,
    glob: false,
    brace: false,
    tilde: false,
    assignment: false,
    redirect: false,
    paren: false,
  };
}

const ANSI_C_ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

/** Decodes `$'…'` from just after the opening quote. */
function readAnsiC(s: string, start: number): { text: string; end: number; dynamic: boolean } | undefined {
  let text = "";
  let dynamic = false;
  let i = start;
  while (i < s.length) {
    const c = s.charAt(i);
    if (c === "'") return { text, end: i + 1, dynamic };
    if (c !== "\\") {
      text += c;
      i += 1;
      continue;
    }
    const e = s.charAt(i + 1);
    if (e === "") return undefined;
    const simple = ANSI_C_ESCAPES[e];
    if (simple !== undefined) {
      text += simple;
      i += 2;
      continue;
    }
    const m = /^(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3})/.exec(s.slice(i + 1));
    if (m) {
      const digits = m[1] ?? "";
      const code = /^[0-7]/.test(digits) ? Number.parseInt(digits, 8) : Number.parseInt(digits.slice(1), 16);
      if (code <= 0x10ffff) text += String.fromCodePoint(code);
      // bash before 4.2 (macOS /bin/bash 3.2) keeps `\u…` / `\U…` as they are: the value depends on the shell.
      if (digits.startsWith("u") || digits.startsWith("U")) dynamic = true;
      i += 1 + digits.length;
      continue;
    }
    // `\cX` and unknown escapes: kept, but the value is not certain.
    dynamic = true;
    text += `\\${e}`;
    i += 2;
  }
  return undefined;
}

/**
 * Splits one simple command (a `splitBashCommand` segment) into shell words: quotes removed, escapes resolved,
 * whitespace collapsed. Marks what a static reading cannot know (expansions) and redirections. Undefined when a
 * quote is never closed.
 */
export function shellWords(segment: string): ShellWord[] | undefined {
  const words: ShellWord[] = [];
  let word: ShellWord | undefined;
  /** Nothing in the current word was quoted or escaped (for `NAME=` and `2>` detection). */
  let unquoted = true;
  let redirectTarget = false;
  const current = (): ShellWord => {
    if (!word) {
      word = plainWord();
      unquoted = true;
    }
    return word;
  };
  const finish = () => {
    if (!word) return;
    if (redirectTarget) {
      word.redirect = true;
      redirectTarget = false;
    }
    words.push(word);
    word = undefined;
  };

  let i = 0;
  while (i < segment.length) {
    const c = segment.charAt(i);
    const next = segment.charAt(i + 1);
    if (c === " " || c === "\t" || c === "\n") {
      finish();
      i += 1;
      continue;
    }
    if (c === "'") {
      const close = segment.indexOf("'", i + 1);
      if (close < 0) return undefined;
      current().value += segment.slice(i + 1, close);
      unquoted = false;
      i = close + 1;
      continue;
    }
    if (c === "$" && next === "'") {
      const read = readAnsiC(segment, i + 2);
      if (!read) return undefined;
      const w = current();
      w.value += read.text;
      if (read.dynamic) w.dynamic = true;
      unquoted = false;
      i = read.end;
      continue;
    }
    if (c === '"' || (c === "$" && next === '"')) {
      const w = current();
      unquoted = false;
      i += c === "$" ? 2 : 1;
      let closed = false;
      while (i < segment.length) {
        const d = segment.charAt(i);
        const after = segment.charAt(i + 1);
        if (d === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (d === "\\" && (after === "$" || after === "`" || after === '"' || after === "\\" || after === "\n")) {
          if (after !== "\n") w.value += after;
          i += 2;
          continue;
        }
        if (d === "$" && after === "{") {
          const end = plainBraceExpansionEnd(segment, i);
          if (end === undefined) return undefined; // audit A-5: where the word ends is not certain
          w.dynamic = true;
          w.value += segment.slice(i, end);
          i = end;
          continue;
        }
        if ((d === "$" && EXPANSION_START.test(after)) || d === "`") w.dynamic = true;
        w.value += d;
        i += 1;
      }
      if (!closed) return undefined;
      continue;
    }
    if (c === "\\") {
      const w = current();
      unquoted = false;
      w.value += next === "" ? c : next;
      i += next === "" ? 1 : 2;
      continue;
    }
    if (c === "(" || c === ")") {
      finish();
      words.push({ ...plainWord(c), paren: true });
      i += 1;
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && next === ">")) {
      if (word && unquoted && /^\d+$/.test(word.value)) word.redirect = true; // the `2` of `2>`
      finish();
      const operator = REDIRECT_OPERATOR.exec(segment.slice(i))?.[1] ?? c;
      words.push({ ...plainWord(operator), redirect: true });
      redirectTarget = true;
      i += operator.length;
      continue;
    }
    const w = current();
    if (c === "$" && next === "{") {
      // One unit, blanks and `#` included (`${x:-a #b}`), the way bash reads it.
      const end = plainBraceExpansionEnd(segment, i);
      if (end === undefined) return undefined;
      w.dynamic = true;
      w.value += segment.slice(i, end);
      i = end;
      continue;
    }
    if ((c === "$" && EXPANSION_START.test(next)) || c === "`") w.dynamic = true;
    else if (c === "*" || c === "?" || c === "[") w.glob = true;
    else if (c === "{" || c === "}") w.brace = true;
    else if (c === "~" && w.value === "" && unquoted) w.tilde = true;
    else if (c === "=" && unquoted && !w.assignment && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w.value)) w.assignment = true;
    w.value += c;
    i += 1;
  }
  finish();
  return words;
}

/** A command a shell line runs, as words, after wrappers (`env`, `sh -c`, `xargs`, …) are taken off. */
export interface ShellCommand {
  /** The first word is the command's base name (`/usr/bin/git` → `git`). */
  words: ShellWord[];
  /** More arguments are appended at run time (`xargs`). */
  openEnded: boolean;
}

export interface ShellCommands {
  /** Every command found, wrappers included (`sudo env git push` gives `sudo …`, `env …` and `git push`). */
  commands: ShellCommand[];
  /** Part of the line cannot be judged statically: expansions in command names, substitutions, `eval` of
   * unknown text, a shell reading a script, grouping, `source`, … */
  unknown: boolean;
}

const MAX_UNWRAP_DEPTH = 4;
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
const LEADING_KEYWORDS = new Set(["!", "{", "then", "do", "else", "elif", "if", "while", "until"]);
/** Commands that run code the line does not show. */
const OPAQUE_COMMANDS = new Set(["source", ".", "case", "function", "coproc", "select", "trap", "alias"]);
/**
 * Programs that run other programs or code of their own, which a deny rule cannot see into: interpreters (an awk
 * program can call `system()`), and wrappers whose options are not followed here (`caffeinate -i touch x`, `script
 * -q /dev/null touch x`). A line that uses one is "unknown" to deny rules, so it asks instead of running past them
 * (security audit 2026-12-03, A-8).
 */
const RUNS_OTHER_CODE = new Set([
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "perl",
  "python",
  "python2",
  "python3",
  "ruby",
  "node",
  "nodejs",
  "deno",
  "bun",
  "php",
  "lua",
  "luajit",
  "tclsh",
  "wish",
  "expect",
  "osascript",
  "Rscript",
  "pwsh",
  "powershell",
  "cmd",
  "caffeinate",
  "script",
  "chroot",
  "unshare",
  "setsid",
  "flock",
  "watch",
  "ionice",
  "taskset",
  "chrt",
  "numactl",
  "firejail",
  "proxychains",
  "proxychains4",
  "torsocks",
  "unbuffer",
  "parallel",
  "make",
  "gmake",
  "just",
  "tmux",
  "screen",
  "ssh",
  "busybox",
  "env-run",
  "dbus-launch",
  "systemd-run",
  "launchctl",
  "open",
]);

interface OptionSpec {
  /** Short flags without a value. */
  flags?: string;
  /** Short options followed by a value (attached or as the next word). */
  values?: string;
  /** Short options whose value, if any, must be attached (`-i{}`). */
  attached?: string;
  long?: readonly string[];
  /** Long options with a value (`--x=v` or `--x v`). */
  longValues?: readonly string[];
  /** Long options with an optional attached value (`--x` or `--x=v`). */
  longOptional?: readonly string[];
}

/** Index of the first operand after the options, or undefined when an option is not known. */
function skipOptions(words: readonly ShellWord[], spec: OptionSpec): number | undefined {
  let k = 0;
  while (k < words.length) {
    const word = words[k] as ShellWord;
    const v = word.value;
    if (word.dynamic) return undefined;
    if (v === "--") return k + 1;
    if (!v.startsWith("-") || v === "-") return k;
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const name = eq < 0 ? v : v.slice(0, eq);
      if (spec.longValues?.includes(name)) k += eq < 0 ? 2 : 1;
      else if (spec.longOptional?.includes(name)) k += 1;
      else if (eq < 0 && spec.long?.includes(name)) k += 1;
      else return undefined;
      continue;
    }
    let step = 1;
    for (let j = 1; j < v.length; j++) {
      const ch = v.charAt(j);
      if (spec.attached?.includes(ch)) break;
      if (spec.values?.includes(ch)) {
        if (j === v.length - 1) step = 2;
        break;
      }
      if (!spec.flags?.includes(ch)) return undefined;
    }
    k += step;
  }
  return k;
}

const WRAPPER_OPTIONS: Record<string, OptionSpec> = {
  nice: { flags: "0123456789", values: "n", longValues: ["--adjustment"] },
  nohup: {},
  builtin: {},
  time: {
    flags: "pavq",
    values: "of",
    long: ["--portability", "--verbose", "--append", "--quiet"],
    longValues: ["--output", "--format"],
  },
  exec: { flags: "cl", values: "a" },
  sudo: {
    flags: "AbEHiKklnPSsv",
    values: "CDghpRrtTUu",
    long: ["--preserve-env", "--login", "--shell", "--non-interactive", "--stdin", "--background", "--set-home"],
    longValues: ["--user", "--group", "--chdir", "--prompt", "--host", "--role", "--type", "--other-user"],
  },
  doas: { flags: "ns", values: "uC" },
  stdbuf: { values: "ioe", longValues: ["--input", "--output", "--error"] },
  timeout: {
    flags: "v",
    values: "ks",
    long: ["--preserve-status", "--foreground", "--verbose"],
    longValues: ["--kill-after", "--signal"],
  },
};

const XARGS_OPTIONS: OptionSpec = {
  flags: "0rtpxo",
  values: "ILnPsdEa",
  attached: "ile",
  long: ["--null", "--no-run-if-empty", "--verbose", "--interactive", "--exit", "--open-tty", "--show-limits"],
  longValues: [
    "--arg-file",
    "--delimiter",
    "--max-args",
    "--max-lines",
    "--max-procs",
    "--max-chars",
    "--process-slot-var",
  ],
  longOptional: ["--replace", "--eof"],
};

const GIT_GLOBAL_FLAGS = new Set([
  "--no-pager",
  "-p",
  "--paginate",
  "-P",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--no-advice",
  "--html-path",
  "--man-path",
  "--info-path",
  "--version",
  "--help",
]);
const GIT_GLOBAL_VALUES = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);

/** `git [global options] <subcommand> …`: index of the subcommand, or undefined for an unknown option. */
function gitSubcommandIndex(args: readonly ShellWord[]): number | undefined {
  let k = 0;
  while (k < args.length) {
    const word = args[k] as ShellWord;
    const v = word.value;
    if (word.dynamic) return undefined;
    if (!v.startsWith("-")) return k;
    const eq = v.indexOf("=");
    const name = eq < 0 ? v : v.slice(0, eq);
    if (GIT_GLOBAL_FLAGS.has(v) || name === "--exec-path" || name === "--list-cmds") k += 1;
    else if (GIT_GLOBAL_VALUES.has(name)) k += eq < 0 ? 2 : 1;
    else return undefined;
  }
  return k;
}

/** The base name of a command word: `/usr/bin/git` and `C:\Git\bin\git.exe` are `git`. */
function commandName(value: string): string {
  const base = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
  return base.replace(/\.exe$/i, "");
}

function isLiteral(word: ShellWord | undefined): word is ShellWord {
  return word !== undefined && !word.dynamic && !word.glob && !word.brace;
}

/** The commands a shell line runs, with wrappers unwrapped (bounded depth). */
export function shellCommandsOf(line: string): ShellCommands {
  const out: ShellCommands = { commands: [], unknown: false };
  collectLine(line, 0, out);
  return out;
}

function collectLine(line: string, depth: number, out: ShellCommands): void {
  if (depth > MAX_UNWRAP_DEPTH) {
    out.unknown = true;
    return;
  }
  const analysis = splitBashCommand(line);
  if (analysis.unbalanced || analysis.hasSubstitution || analysis.hasGrouping || analysis.complexExpansion) {
    out.unknown = true;
  }
  for (const segment of analysis.segments) {
    const words = shellWords(segment);
    if (!words) {
      out.unknown = true;
      continue;
    }
    unwrap(
      words.filter((w) => !w.redirect && !w.paren),
      depth,
      out,
      false,
    );
  }
}

function unwrap(input: readonly ShellWord[], depth: number, out: ShellCommands, openEnded: boolean): void {
  let start = 0;
  while (isLiteral(input[start]) && LEADING_KEYWORDS.has((input[start] as ShellWord).value)) start += 1;
  while (input[start]?.assignment) start += 1;
  let end = input.length;
  while (end > start && isLiteral(input[end - 1]) && (input[end - 1] as ShellWord).value === "}") end -= 1;
  const words = input.slice(start, end);
  const first = words[0];
  if (!first) return;
  if (depth > MAX_UNWRAP_DEPTH || !isLiteral(first)) {
    out.unknown = true;
    return;
  }
  const name = commandName(first.value);
  const rest = words.slice(1);
  out.commands.push({ words: [{ ...first, value: name }, ...rest], openEnded });
  const inner = (from: number | undefined, more = openEnded) => {
    if (from === undefined) out.unknown = true;
    else unwrap(rest.slice(from), depth + 1, out, more);
  };

  if (OPAQUE_COMMANDS.has(name) || RUNS_OTHER_CODE.has(name) || RUNS_OTHER_CODE.has(name.toLowerCase())) {
    out.unknown = true;
    return;
  }
  const wrapper = Object.hasOwn(WRAPPER_OPTIONS, name) ? WRAPPER_OPTIONS[name] : undefined;
  if (wrapper !== undefined) {
    const at = skipOptions(rest, wrapper);
    // `timeout` takes the duration first.
    inner(name === "timeout" && at !== undefined ? at + 1 : at);
    return;
  }
  switch (name) {
    case "env":
      inner(skipEnvOptions(rest));
      return;
    case "command": {
      const at = skipOptions(rest, { flags: "pvV" });
      // `command -v` / `-V` only look the name up.
      if (!rest.slice(0, at ?? 0).some((w) => /^-[pvV]*[vV]/.test(w.value))) inner(at);
      return;
    }
    case "xargs": {
      const at = skipOptions(rest, XARGS_OPTIONS);
      if (at === undefined) {
        out.unknown = true;
        return;
      }
      const replace = xargsReplaceString(rest.slice(0, at));
      const command = rest
        .slice(at)
        .map((w, k) => (k > 0 && replace !== undefined && w.value.includes(replace) ? { ...w, dynamic: true } : w));
      unwrap(command, depth + 1, out, true);
      return;
    }
    case "eval":
      if (rest.some((w) => w.dynamic)) out.unknown = true;
      else collectLine(rest.map((w) => w.value).join(" "), depth + 1, out);
      return;
    case "find":
      unwrapFindExec(rest, depth, out);
      return;
    case "git": {
      const at = gitSubcommandIndex(rest);
      // `-c alias.x='!cmd'` or `--config-env` can make any subcommand run a program (audit A-8).
      const configured = rest
        .slice(0, at ?? rest.length)
        .some((w) => w.value === "-c" || w.value === "--config-env" || w.value.startsWith("--config-env="));
      if (at === undefined || configured) out.unknown = true;
      if (at !== undefined && at > 0)
        out.commands.push({ words: [{ ...first, value: name }, ...rest.slice(at)], openEnded });
      return;
    }
    default:
      if (SHELL_NAMES.has(name)) unwrapShell(rest, depth, out);
  }
}

function skipEnvOptions(words: readonly ShellWord[]): number | undefined {
  let k = 0;
  while (k < words.length) {
    const word = words[k] as ShellWord;
    const v = word.value;
    if (word.dynamic) return undefined;
    if (["-", "-i", "--ignore-environment", "-0", "--null", "-v", "--debug"].includes(v)) k += 1;
    else if (["-u", "-C", "--unset", "--chdir"].includes(v)) k += 2;
    else if (/^-[uC]./.test(v) || /^--(unset|chdir)=/.test(v)) k += 1;
    else if (v === "--") k += 1;
    else if (v.startsWith("-"))
      return undefined; // `-S` splits a string into a command line, and unknown options
    else if (word.assignment) k += 1;
    else break;
  }
  return k;
}

function xargsReplaceString(options: readonly ShellWord[]): string | undefined {
  for (let k = 0; k < options.length; k++) {
    const v = (options[k] as ShellWord).value;
    if (v === "-I") return options[k + 1]?.value;
    if (/^-I./.test(v)) return v.slice(2);
    if (/^-i/.test(v)) return v.length > 2 ? v.slice(2) : "{}";
    if (v === "--replace") return "{}";
    if (v.startsWith("--replace=")) return v.slice("--replace=".length);
  }
  return undefined;
}

/** `find … -exec cmd {} ;` runs `cmd` for each file. */
function unwrapFindExec(args: readonly ShellWord[], depth: number, out: ShellCommands): void {
  for (let k = 0; k < args.length; k++) {
    const v = (args[k] as ShellWord).value;
    if (v !== "-exec" && v !== "-execdir" && v !== "-ok" && v !== "-okdir") continue;
    let end = k + 1;
    while (end < args.length && (args[end] as ShellWord).value !== ";" && (args[end] as ShellWord).value !== "+")
      end += 1;
    const command = args.slice(k + 1, end).map((w) => (w.value.includes("{}") ? { ...w, dynamic: true } : w));
    unwrap(command, depth + 1, out, false);
    k = end;
  }
}

/** `sh -c 'script'` runs the script; a shell without `-c` reads a script file or stdin, which cannot be judged. */
function unwrapShell(args: readonly ShellWord[], depth: number, out: ShellCommands): void {
  let k = 0;
  let command = false;
  while (k < args.length) {
    const word = args[k] as ShellWord;
    const v = word.value;
    if (word.dynamic) break;
    if (v === "--" || v === "-") {
      k += 1;
      break;
    }
    if (["-o", "+o", "-O", "+O", "--rcfile", "--init-file"].includes(v)) k += 2;
    else if (v.startsWith("--")) k += 1;
    else if (/^[-+][A-Za-z]+$/.test(v)) {
      if (v.startsWith("-") && v.includes("c")) command = true;
      k += 1;
    } else break;
  }
  const script = args[k];
  if (!command || script === undefined || script.dynamic) {
    out.unknown = true;
    return;
  }
  collectLine(script.value, depth + 1, out);
}

export type ShellMatch = "match" | "nomatch" | "unknown";

/** Compares a command's leading words with a rule's words. Unknown words at a compared position are "unknown". */
function matchCommandWords(command: ShellCommand, pattern: readonly string[], exact: boolean): ShellMatch {
  if (pattern.length === 0) return "nomatch";
  for (let k = 0; k < pattern.length; k++) {
    const word = command.words[k];
    if (word === undefined) return command.openEnded ? "unknown" : "nomatch";
    if (!isLiteral(word)) return "unknown";
    // The command name in any case: `TOUCH` runs `touch` on a case-insensitive file system (audit A-8).
    const same = k === 0 ? word.value.toLowerCase() === (pattern[k] ?? "").toLowerCase() : word.value === pattern[k];
    if (!same) return "nomatch";
  }
  if (!exact) return "match";
  if (command.words.length !== pattern.length) return "nomatch";
  return command.openEnded ? "unknown" : "match";
}

/** The words a rule's command text stands for, normalized like a command line (`git -C . push` is `git push`). */
function ruleWords(text: string): string[] | undefined {
  const parsed = shellCommandsOf(text);
  const last = parsed.commands.at(-1);
  return last ? last.words.map((w) => w.value) : undefined;
}

/**
 * How a deny rule for shell commands applies to a command line: "match" when some command the line runs matches
 * (after removing quotes, collapsing whitespace and unwrapping `env`, `command`, `nice`, `nohup`, `time`, `exec`,
 * `xargs`, `sudo`, `timeout`, `eval`, `find -exec`, `sh -c '…'` and git's global options), "unknown" when a part of
 * the line cannot be judged, else "nomatch".
 */
export function shellDenyMatch(
  matcher: { kind: "bashExact"; command: string } | { kind: "bashPrefix"; prefix: string },
  command: string,
): ShellMatch {
  if (commandMatches(matcher, command)) return "match";
  if (splitBashCommand(command).segments.some((s) => commandMatches(matcher, s))) return "match";
  const text = matcher.kind === "bashExact" ? matcher.command : matcher.prefix;
  // An exact rule for a whole line with several commands matches that line only.
  if (matcher.kind === "bashExact" && splitBashCommand(text).segments.length > 1) return "nomatch";
  const pattern = ruleWords(text);
  if (pattern === undefined) return "nomatch";
  const parsed = shellCommandsOf(command);
  let result: ShellMatch = parsed.unknown ? "unknown" : "nomatch";
  for (const c of parsed.commands) {
    const found = matchCommandWords(c, pattern, matcher.kind === "bashExact");
    if (found === "match") return "match";
    if (found === "unknown") result = "unknown";
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Read-only shell commands (plan mode)
// ---------------------------------------------------------------------------------------------
//
// The command set started from `isSafeCommand` in Pi's plan-mode example extension
// (@earendil-works/pi-coding-agent, examples/extensions/plan-mode/utils.ts, MIT License,
// Copyright (c) Mario Zechner and contributors). Upstream matches command names with regular expressions; here
// every command has an argument-level allow-list instead: only the listed options pass, anything unknown makes
// the line not read-only. Commands that can write, run programs or send data through their options were dropped
// (awk, sed, curl, wget, npm, yarn, pnpm, bat, sort, uniq, less, more, env, printenv, ps, top, xargs, git
// subcommands other than plain reads, …), and so was everything that reads other processes' environments.
// Operands are paths unless the spec says otherwise; plan mode asks when one leaves the workspace or is a secret.

interface ArgSpec {
  /** Options without a value. Single-letter ones may be combined (`-rn`). */
  flags?: readonly string[];
  /**
   * Options followed by a value: `-n 5`, `-n5`, `--lines 5`, `--lines=5`. A value given as a separate word must not
   * look like an option, and it is judged as a path as well: a tool that does not take the next word as a value (an
   * optional value, GNU and BSD differences) reads it as an operand instead (security audit A-2, A-4).
   */
  values?: readonly string[];
  /** Options whose value is a count: `^[+-]?\d+` with a short unit suffix (`-n 5`, `-n -3`, `-c 1K`). */
  numberValues?: readonly string[];
  /** Options whose value is a path (checked like an operand). */
  pathValues?: readonly string[];
  /** Long options that take an optional `=value` (`--color`, `--color=never`). */
  optional?: readonly string[];
  /**
   * Options whose optional numeric value must be attached (`-U`, `-U3`, `--unified`, `--unified=3`): alone they take
   * no value, so the next word is never theirs (git's `-U`, audit A-2).
   */
  attachedNumber?: readonly string[];
  /**
   * The tool reads options after operands (GNU style permutation, git, clap). Without it, a spec with value options
   * stops being read-only at an option after the first operand: BSD tools read it as a file name instead (audit A-4).
   */
  permute?: boolean;
  /** Operands are allowed only when one of these flags is present (`git branch` creates a branch without `--list`). */
  operandsOnlyWith?: readonly string[];
  /** `-20` (head, tail, git log). */
  numeric?: boolean;
  /** Every option is harmless (ls). */
  anyOption?: boolean;
  /** Leading operands that are patterns or expressions, not paths. */
  patterns?: number;
  /** Options that supply the pattern, so that no operand is one (`grep -e`). */
  patternOptions?: readonly string[];
  /** `paths` (default), `none` (no operands allowed), `text` (operands are not paths). */
  operands?: "paths" | "none" | "text";
  /** Extra check on the words after the command name. */
  check?: (args: readonly ShellWord[]) => boolean;
  /**
   * The tool searches its folder operands recursively (`.` when none is given): given the options seen, how it
   * filters what it reads. A secret file it reaches makes the line ask (security audit A-7).
   */
  tree?: (seen: SeenOptions) => TreeFilter | undefined;
  /** Operands must be files: the tool reads the files a folder operand holds, following links (`diff d e`, A-6). */
  fileOperands?: boolean;
  /**
   * With two operands or more, the first two may be folders the tool compares file by file, hidden files and `.git`
   * included, whatever `.gitignore` says: `git diff <a> <b>` outside a work tree (or with a path outside it) is
   * `git diff --no-index`. Both are then judged as recursive reads (security review 2026-12-08).
   */
  pairedFolders?: boolean;
}

/** The options `readOnlyArgs` accepted: flags by name, and each value option with its value, in order. */
interface SeenOptions {
  flags: ReadonlySet<string>;
  values: readonly (readonly [string, string])[];
}

/** A path a read-only shell line reads. */
export interface ShellRead {
  /** As written: relative to the working directory, absolute or `~/…`. */
  path: string;
  /** The tool searches the folder recursively with this filter (`grep -r`, `rg`, `git grep`). */
  tree?: TreeFilter;
  /** The tool reads the files inside a folder given here, following links: only a file is judged (`diff`). */
  fileOnly?: boolean;
}

function valuesOf(seen: SeenOptions, ...names: string[]): string[] {
  return seen.values.filter(([name]) => names.includes(name)).map(([, value]) => value);
}

/** A short option letter (alone or in a group) or a long option, before `--`. */
function hasOption(args: readonly ShellWord[], letters: string, longs: readonly string[]): boolean {
  for (const word of args) {
    const v = word.value;
    if (v === "--") return false;
    if (longs.some((long) => v === long || v.startsWith(`${long}=`))) return true;
    if (/^-[^-]/.test(v) && [...letters].some((c) => v.slice(1).includes(c))) return true;
  }
  return false;
}

const COUNT_VALUE = /^[+-]?\d+[A-Za-z]{0,3}$/;
const ATTACHED_NUMBER = /^\d+$/;

/** The paths a command reads, or undefined when its arguments are not all on the allow-list. */
function readOnlyArgs(spec: ArgSpec, args: readonly ShellWord[]): ShellRead[] | undefined {
  if (spec.check && !spec.check(args)) return undefined;
  const paths: string[] = [];
  const operands: string[] = [];
  const flagsSeen = new Set<string>();
  const valuesSeen: [string, string][] = [];
  let patternGiven = false;
  let options = true;
  /** `value` is a separate word (`-n 5`), not attached (`-n5`, `--lines=5`). */
  const take = (name: string, value: string | undefined, separate: boolean): boolean => {
    if (value === undefined) return false;
    if (spec.numberValues?.includes(name)) {
      if (!COUNT_VALUE.test(value)) return false;
    } else {
      // An option is never a value: `-U --output=x`, `--format --sort x` (audit A-2, A-9).
      if (separate && value.startsWith("-")) return false;
      // Judged as a path too, in case the tool does not take it as the value (audit A-4).
      if (separate || spec.pathValues?.includes(name)) paths.push(value);
    }
    if (spec.patternOptions?.includes(name)) patternGiven = true;
    valuesSeen.push([name, value]);
    return true;
  };
  const hasValue = (name: string) =>
    spec.values?.includes(name) === true ||
    spec.numberValues?.includes(name) === true ||
    spec.pathValues?.includes(name) === true;
  const strictOrder =
    spec.permute !== true &&
    ((spec.values?.length ?? 0) > 0 || (spec.numberValues?.length ?? 0) > 0 || (spec.pathValues?.length ?? 0) > 0);

  for (let k = 0; k < args.length; k++) {
    const v = (args[k] as ShellWord).value;
    if (!options || !v.startsWith("-") || v === "-") {
      operands.push(v);
      continue;
    }
    if (v === "--") {
      options = false;
      continue;
    }
    // BSD getopt stops at the first operand: `head a.txt -n <file>` reads `-n` and `<file>` as files (audit A-4).
    if (strictOrder && operands.length > 0) return undefined;
    if (spec.anyOption) continue;
    if (spec.numeric && /^-\d+$/.test(v)) continue;
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const name = eq < 0 ? v : v.slice(0, eq);
      if (spec.attachedNumber?.includes(name)) {
        if (eq >= 0 && !ATTACHED_NUMBER.test(v.slice(eq + 1))) return undefined;
      } else if (hasValue(name)) {
        if (!take(name, eq < 0 ? args[++k]?.value : v.slice(eq + 1), eq < 0)) return undefined;
      } else if (spec.optional?.includes(name)) {
        // `--color` or `--color=never`
      } else if (eq >= 0 || !spec.flags?.includes(name)) {
        return undefined;
      } else {
        flagsSeen.add(name);
      }
      continue;
    }
    if (spec.flags?.includes(v)) {
      flagsSeen.add(v);
      continue;
    }
    const attached = spec.attachedNumber?.find((name) => !name.startsWith("--") && v.startsWith(name));
    if (attached !== undefined) {
      if (v !== attached && !ATTACHED_NUMBER.test(v.slice(attached.length))) return undefined;
      continue;
    }
    if (hasValue(v)) {
      if (!take(v, args[++k]?.value, true)) return undefined;
      continue;
    }
    // Combined single letters, the last one possibly taking a value (`-rn`, `-n5`, `-A 3`).
    for (let j = 1; j < v.length; j++) {
      const flag = `-${v.charAt(j)}`;
      if (hasValue(flag)) {
        const rest = v.slice(j + 1);
        if (!take(flag, rest !== "" ? rest : args[++k]?.value, rest === "")) return undefined;
        break;
      }
      if (!spec.flags?.includes(flag)) return undefined;
      flagsSeen.add(flag);
    }
  }
  if (spec.operandsOnlyWith && operands.length > 0 && !spec.operandsOnlyWith.some((f) => flagsSeen.has(f))) {
    return undefined;
  }
  if (spec.operands === "none" && operands.length > 0) return undefined;
  const fileOnly = spec.fileOperands === true ? { fileOnly: true } : {};
  const reads: ShellRead[] = paths.map((path) => ({ path, ...fileOnly }));
  if (spec.operands === "text") return reads;
  const tree = spec.tree?.({ flags: flagsSeen, values: valuesSeen });
  const skip = patternGiven ? 0 : (spec.patterns ?? 0);
  const searched = operands.slice(skip).filter((operand) => operand !== "-");
  if (tree !== undefined && searched.length === 0) searched.push(".");
  const paired = spec.pairedFolders === true && searched.length >= 2;
  for (const [k, path] of searched.entries()) {
    const walk = tree ?? (paired && k < 2 ? PAIRED_FOLDER_TREE : undefined);
    reads.push({ path, ...fileOnly, ...(walk !== undefined ? { tree: walk } : {}) });
  }
  return reads;
}

/** How `git diff --no-index` reads two folders: every file below them, hidden ones and `.git` too. */
const PAIRED_FOLDER_TREE: TreeFilter = { hidden: true, gitignore: false };

const GREP_SPEC: ArgSpec = {
  flags: [
    ..."ivnclLhHrwxEFGPoqsaIzZbUT".split("").map((c) => `-${c}`),
    "--count",
    "--files-with-matches",
    "--files-without-match",
    "--ignore-case",
    "--no-ignore-case",
    "--invert-match",
    "--line-number",
    "--no-filename",
    "--with-filename",
    "--recursive",
    "--word-regexp",
    "--line-regexp",
    "--extended-regexp",
    "--fixed-strings",
    "--basic-regexp",
    "--perl-regexp",
    "--only-matching",
    "--quiet",
    "--silent",
    "--no-messages",
    "--text",
    "--null",
    "--null-data",
    "--byte-offset",
    "--initial-tab",
  ],
  values: ["-e", "--regexp", "--include", "--exclude", "--exclude-dir", "--binary-files", "--label"],
  numberValues: ["-A", "-B", "-C", "-m", "--context", "--after-context", "--before-context", "--max-count"],
  pathValues: ["-f", "--file"],
  optional: ["--color", "--colour"],
  patterns: 1,
  patternOptions: ["-e", "--regexp", "-f", "--file"],
  // `-r` reads every file below its folders, hidden and ignored ones too; links found there are not followed.
  // GNU grep reads files that match no `--include` or `--exclude` unless the first of them is an `--include`.
  tree: (seen) =>
    seen.flags.has("-r") || seen.flags.has("--recursive")
      ? {
          hidden: true,
          gitignore: false,
          include: valuesOf(seen, "--include"),
          exclude: valuesOf(seen, "--exclude"),
          excludeBeforeInclude:
            seen.values.find(([name]) => name === "--include" || name === "--exclude")?.[0] === "--exclude",
          excludeDir: valuesOf(seen, "--exclude-dir"),
        }
      : undefined,
};

const RG_SPEC: ArgSpec = {
  flags: [
    ..."isSvnNlcwxFoqHIUP0u".split("").map((c) => `-${c}`),
    "--hidden",
    "--no-ignore",
    "--no-ignore-vcs",
    "--no-ignore-parent",
    "--no-config",
    "--files",
    "--files-with-matches",
    "--files-without-match",
    "--count",
    "--count-matches",
    "--ignore-case",
    "--smart-case",
    "--case-sensitive",
    "--invert-match",
    "--line-number",
    "--no-line-number",
    "--word-regexp",
    "--line-regexp",
    "--fixed-strings",
    "--only-matching",
    "--quiet",
    "--json",
    "--heading",
    "--no-heading",
    "--vimgrep",
    "--with-filename",
    "--no-filename",
    "--no-messages",
    "--multiline",
    "--pcre2",
    "--sort-files",
    "--stats",
    "--trim",
    "--null",
    "--column",
    "--no-column",
    "--byte-offset",
    "--unrestricted",
  ],
  values: [
    "-e",
    "-g",
    "-t",
    "-T",
    "-r",
    "--glob",
    "--iglob",
    "--type",
    "--type-not",
    "--regexp",
    "--max-filesize",
    "--sort",
    "--sortr",
    "--color",
    "--replace",
  ],
  numberValues: [
    "-A",
    "-B",
    "-C",
    "-m",
    "-M",
    "--max-count",
    "--context",
    "--after-context",
    "--before-context",
    "--max-columns",
    "--max-depth",
    "--maxdepth",
  ],
  pathValues: ["-f", "--file", "--ignore-file"],
  patterns: 1,
  patternOptions: ["-e", "--regexp", "-f", "--file", "--files"],
  permute: true,
  // ripgrep skips hidden and gitignored files unless told otherwise; `--files` only lists names.
  tree: (seen) => {
    if (seen.flags.has("--files")) return undefined;
    const unrestricted = seen.flags.has("-u") || seen.flags.has("--unrestricted");
    const noIgnore = ["--no-ignore", "--no-ignore-vcs", "--no-ignore-parent"].some((f) => seen.flags.has(f));
    return {
      hidden: unrestricted || seen.flags.has("--hidden"),
      gitignore: !unrestricted && !noIgnore && valuesOf(seen, "--ignore-file").length === 0,
      // ripgrep adds every `--iglob` after every `--glob` (a later glob wins).
      globs: [
        ...valuesOf(seen, "-g", "--glob").map((glob) => ({ glob })),
        ...valuesOf(seen, "--iglob").map((glob) => ({ glob, caseInsensitive: true })),
      ],
    };
  },
};

const GIT_LOG_FLAGS: readonly string[] = [
  "--oneline",
  "--graph",
  "--decorate",
  "--no-decorate",
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--stat",
  "--shortstat",
  "--numstat",
  "--name-only",
  "--name-status",
  "--summary",
  "--compact-summary",
  "--raw",
  "-p",
  "--patch",
  "-u",
  "--no-patch",
  "-s",
  "--reverse",
  "--first-parent",
  "--merges",
  "--no-merges",
  "--abbrev-commit",
  "--no-abbrev-commit",
  "--full-history",
  "--left-right",
  "--cherry-pick",
  "--cherry-mark",
  "--boundary",
  "--topo-order",
  "--date-order",
  "--relative-date",
  "--follow",
  "--no-color",
  "--cached",
  "--staged",
  "-w",
  "--ignore-all-space",
  "-b",
  "--ignore-space-change",
  "--ignore-blank-lines",
  "--minimal",
  "--patience",
  "--histogram",
  "--no-renames",
  "--check",
  "--exit-code",
  "--quiet",
  "--binary",
  "--source",
  "--parents",
  "--children",
  "--no-walk",
  "-m",
  "-c",
  "--cc",
  "--no-ext-diff",
  "--no-textconv",
  "--function-context",
  "-W",
  "-R",
  "--text",
  "-a",
  "--root",
  "--no-prefix",
  "-z",
  "--use-mailmap",
  "--no-notes",
  "-M",
  "-C",
  "-B",
  "-D",
  "--irreversible-delete",
];
export const GIT_LOG_VALUES: readonly string[] = [
  "--since",
  "--after",
  "--until",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--format",
  "--date",
  "-S",
  "-G",
  "--diff-filter",
  "-L",
  "--encoding",
  "--diff-merges",
  "--word-diff-regex",
  "--find-object",
];
export const GIT_LOG_NUMBERS: readonly string[] = [
  "-n",
  "--max-count",
  "--skip",
  "--inter-hunk-context",
  "--min-parents",
  "--max-parents",
];
/** `-U` / `--unified` take their value attached only (`-U3`, `--unified=3`): `-U .env` diffs `.env` (audit A-2). */
const GIT_ATTACHED_NUMBERS: readonly string[] = ["-U", "--unified"];
const GIT_LOG_OPTIONAL: readonly string[] = [
  "--stat",
  "--dirstat",
  "--color",
  "--word-diff",
  "--color-words",
  "--relative",
  "--decorate",
  "--abbrev",
  "--find-renames",
  "--find-copies",
  "--pretty",
  "--branches",
  "--tags",
  "--remotes",
  "--ignore-submodules",
  "--submodule",
];

const GIT_LOG_SPEC: ArgSpec = {
  flags: GIT_LOG_FLAGS,
  values: GIT_LOG_VALUES,
  numberValues: GIT_LOG_NUMBERS,
  attachedNumber: GIT_ATTACHED_NUMBERS,
  optional: GIT_LOG_OPTIONAL,
  permute: true,
};

const GIT_SUBCOMMANDS: Record<string, ArgSpec> = {
  status: {
    flags: [
      "-s",
      "--short",
      "-b",
      "--branch",
      "--long",
      "-v",
      "--verbose",
      "-z",
      "--show-stash",
      "--ahead-behind",
      "-u",
      "-uno",
      "-unormal",
      "-uall",
    ],
    optional: ["--porcelain", "--ignored", "--untracked-files", "--renames", "--no-renames", "--column"],
  },
  log: { ...GIT_LOG_SPEC, numeric: true },
  show: GIT_LOG_SPEC,
  // `--no-index` compares any two files, inside the repository or not, and writes with `--output`: never read-only.
  // Without it, two folders are still compared file by file outside a work tree: `pairedFolders`.
  diff: { ...GIT_LOG_SPEC, pairedFolders: true },
  branch: {
    flags: ["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current", "--no-color", "-l", "--list"],
    values: ["--sort", "--format", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"],
    optional: ["--color", "--column", "--no-column", "--abbrev"],
    operands: "text",
    // Without `--list`, a name creates a branch. Judged on the parsed arguments (audit A-9).
    operandsOnlyWith: ["-l", "--list"],
    permute: true,
  },
  "rev-parse": {
    flags: [
      "--show-toplevel",
      "--show-prefix",
      "--show-cdup",
      "--git-dir",
      "--absolute-git-dir",
      "--git-common-dir",
      "--is-inside-work-tree",
      "--is-inside-git-dir",
      "--is-bare-repository",
      "--is-shallow-repository",
      "--symbolic",
      "--symbolic-full-name",
      "--verify",
      "-q",
      "--quiet",
      "--all",
      "--branches",
      "--tags",
      "--remotes",
      "--show-superproject-working-tree",
    ],
    optional: ["--short", "--abbrev-ref"],
    values: ["--git-path"],
  },
  "ls-files": {
    flags: [
      ..."cdmoisukztvf".split("").map((c) => `-${c}`),
      "--cached",
      "--deleted",
      "--modified",
      "--others",
      "--ignored",
      "--stage",
      "--unmerged",
      "--killed",
      "--directory",
      "--no-empty-directory",
      "--exclude-standard",
      "--full-name",
      "--error-unmatch",
      "--recurse-submodules",
      "--eol",
      "--deduplicate",
    ],
    values: ["-x", "--exclude", "--exclude-per-directory"],
    pathValues: ["-X", "--exclude-from"],
    optional: ["--abbrev"],
  },
  blame: {
    flags: [
      ..."wesltfnpcb".split("").map((c) => `-${c}`),
      "-M",
      "-C",
      "--porcelain",
      "--line-porcelain",
      "--root",
      "--show-email",
      "--show-name",
      "--show-number",
      "--incremental",
      "--minimal",
    ],
    values: ["-L", "--since"],
    pathValues: ["--contents", "-S", "--ignore-revs-file"],
    optional: ["--abbrev", "--color-lines", "--color-by-age"],
  },
  grep: {
    flags: [
      ..."nilLcwvEFGPhHoqaIzpW".split("").map((c) => `-${c}`),
      "--cached",
      "--untracked",
      "--no-index",
      "--heading",
      "--break",
      "--full-name",
      "--recurse-submodules",
      "--line-number",
      "--ignore-case",
      "--files-with-matches",
      "--count",
      "--word-regexp",
      "--invert-match",
      "--all-match",
      "--or",
      "--and",
      "--not",
      "--column",
      "--only-matching",
      "--null",
    ],
    values: ["-e"],
    numberValues: [
      "-A",
      "-B",
      "-C",
      "-m",
      "--max-depth",
      "--context",
      "--after-context",
      "--before-context",
      "--max-count",
      "--threads",
    ],
    pathValues: ["-f"],
    optional: ["--color"],
    patterns: 1,
    patternOptions: ["-e", "-f"],
    // Tracked files (or, with `--untracked` / `--no-index`, more): judged as every file below the folder, but never
    // inside `.git`.
    tree: () => ({ hidden: true, gitignore: false, skipsGitDir: true }),
  },
};

function isValueOf(args: readonly ShellWord[], k: number, valueOptions: readonly string[]): boolean {
  return valueOptions.includes(args[k - 1]?.value ?? "");
}

/**
 * `git [-C <the working directory>] [--no-pager] <read-only subcommand> …`. `-C` to any other folder is not
 * read-only: git would take that folder's configuration — a folder shaped like a bare repository (`HEAD`, `config`,
 * `objects/`, `refs/`, ordinary files a repository can ship) runs its `core.fsmonitor` (security audit A-3).
 */
function gitReadOnly(args: readonly ShellWord[], options: ReadOnlyBashOptions = {}): ShellRead[] | undefined {
  let k = 0;
  while (k < args.length && (args[k] as ShellWord).value.startsWith("-")) {
    const v = (args[k] as ShellWord).value;
    if (v === "-C") {
      const dir = args[k + 1]?.value;
      if (dir === undefined || options.isWorkingDirectory?.(dir) !== true) return undefined;
      k += 2;
    } else if (v === "--no-pager" || v === "-P" || v === "--no-optional-locks" || v === "--literal-pathspecs") {
      k += 1;
    } else {
      return undefined; // `-c` can set a pager, an fsmonitor hook or a diff driver; `--git-dir`, `--exec-path`, …
    }
  }
  const sub = args[k]?.value;
  // Own properties only: `git constructor` must not find Object's (an alias of that name would run).
  const spec = sub !== undefined && Object.hasOwn(GIT_SUBCOMMANDS, sub) ? GIT_SUBCOMMANDS[sub] : undefined;
  if (!spec) return undefined;
  // git reads options after operands (until `--`).
  const rest = readOnlyArgs({ permute: true, ...spec }, args.slice(k + 1));
  if (rest === undefined) return undefined;
  const reads: ShellRead[] = [];
  for (const read of rest) {
    if (read.path.startsWith(":(")) return undefined; // magic pathspecs (`:(top)`, `:(glob)`, …)
    // A pathspec with wildcards matches below the working directory: `git grep x -- 'k*'` finds `key.pem`.
    if (read.tree !== undefined && (hasGlobCharacters(read.path) || read.path.startsWith(":"))) {
      reads.push({ path: ".", tree: read.tree });
      continue;
    }
    reads.push(read);
    // `HEAD:.env`, `:.env`, `:0:.env` name a file as git stores it (audit A-7).
    const object = objectPath(read.path);
    if (object !== undefined) reads.push({ path: object });
  }
  return reads;
}

/** The path of `<rev>:<path>`, `:<path>` or `:<stage>:<path>`, or undefined when there is no colon. */
function objectPath(operand: string): string | undefined {
  const stage = /^:[0-3]:(.*)$/s.exec(operand);
  const at = operand.indexOf(":");
  if (stage === null && at < 0) return undefined;
  const path = stage !== null ? (stage[1] ?? "") : operand.slice(at + 1);
  return path === "" ? "." : path;
}

/** `find <paths> <expression>` with only tests and actions that print. */
const FIND_FLAGS = new Set([
  "-print",
  "-print0",
  "-ls",
  "-empty",
  "-prune",
  "-not",
  "!",
  "-a",
  "-o",
  "-and",
  "-or",
  "-true",
  "-false",
  "-readable",
  "-writable",
  "-executable",
  "-depth",
  "-mount",
  "-xdev",
  "-nouser",
  "-nogroup",
  "(",
  ")",
  ",",
  "-quit",
]);
const FIND_VALUES = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-regextype",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-perm",
  "-user",
  "-group",
  "-uid",
  "-gid",
  "-links",
  "-inum",
  "-printf",
  "-lname",
  "-ilname",
]);
const FIND_PATH_VALUES = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);

function findReadOnly(args: readonly ShellWord[]): ShellRead[] | undefined {
  const paths: string[] = [];
  let k = 0;
  // BSD/GNU options before the paths. `-L` / `-H` / `-follow` follow links out of the tree: not allowed.
  while (k < args.length && ["-P", "-E", "-x", "-s", "-d"].includes((args[k] as ShellWord).value)) k += 1;
  while (k < args.length) {
    const v = (args[k] as ShellWord).value;
    if (v.startsWith("-") || v === "(" || v === "!") break;
    paths.push(v);
    k += 1;
  }
  while (k < args.length) {
    const v = (args[k] as ShellWord).value;
    if (FIND_FLAGS.has(v)) k += 1;
    else if (FIND_VALUES.has(v) && k + 1 < args.length) k += 2;
    else if (FIND_PATH_VALUES.has(v) && k + 1 < args.length) {
      paths.push((args[k + 1] as ShellWord).value);
      k += 2;
    } else return undefined;
  }
  return (paths.length > 0 ? paths : ["."]).map((path) => ({ path }));
}

const JQ_UNSAFE = /\$ENV|\benv\b|\binput_filename\b|\bimport\b|\binclude\b|\$__prog_args/;

/**
 * `jq` filters cannot write or run programs, but `env` / `$ENV` dump the environment and modules load files. jq 1.6
 * reads a variable as `$` then a name, with blanks and comments allowed between (`$ ENV`): the filter is also checked
 * with those removed (security review 2026-12-08).
 */
function jqFilterIsSafe(args: readonly ShellWord[]): boolean {
  return args.every((w) => {
    const joined = w.value.replace(/\$(?:\s|#[^\n]*(?:\n|$))+/g, () => "$");
    return !JQ_UNSAFE.test(w.value) && !JQ_UNSAFE.test(joined);
  });
}

/** `--version` only. Package managers are missing on purpose: `yarn --version` runs the repository's `yarnPath`. */
const VERSION_ONLY = new Set([
  "node",
  "python",
  "python3",
  "rustc",
  "java",
  "ruby",
  "php",
  "gcc",
  "clang",
  "make",
  "cmake",
  "docker",
  "uv",
  "pip",
  "pip3",
  "tsc",
  "deno",
]);

const READ_ONLY_COMMANDS: Record<
  string,
  ArgSpec | ((args: readonly ShellWord[], options: ReadOnlyBashOptions) => ShellRead[] | undefined)
> = {
  cat: {
    flags: [
      ..."AbeEnstTuv".split("").map((c) => `-${c}`),
      "--number",
      "--number-nonblank",
      "--squeeze-blank",
      "--show-all",
      "--show-ends",
      "--show-tabs",
      "--show-nonprinting",
    ],
  },
  head: {
    flags: ["-q", "-v", "--quiet", "--silent", "--verbose"],
    numberValues: ["-n", "-c", "--lines", "--bytes"],
    numeric: true,
  },
  tail: {
    flags: ["-q", "-v", "-r", "--quiet", "--silent", "--verbose"],
    numberValues: ["-n", "-c", "--lines", "--bytes"],
    numeric: true,
  },
  wc: {
    flags: ["-l", "-w", "-c", "-m", "-L", "--lines", "--words", "--bytes", "--chars", "--max-line-length"],
  },
  grep: GREP_SPEC,
  egrep: GREP_SPEC,
  fgrep: GREP_SPEC,
  rg: RG_SPEC,
  find: findReadOnly,
  fd: {
    flags: [
      ..."HIusiFgap0q".split("").map((c) => `-${c}`),
      "--hidden",
      "--no-ignore",
      "--no-ignore-vcs",
      "--case-sensitive",
      "--ignore-case",
      "--glob",
      "--regex",
      "--fixed-strings",
      "--absolute-path",
      "--full-path",
      "--print0",
      "--one-file-system",
      "--prune",
      "--quiet",
      "--show-errors",
      "--no-require-git",
    ],
    values: [
      "-t",
      "-e",
      "-E",
      "-S",
      "--type",
      "--extension",
      "--exclude",
      "--size",
      "--changed-within",
      "--changed-before",
      "--color",
    ],
    numberValues: ["-d", "--max-depth", "--min-depth", "--exact-depth", "--max-results"],
    pathValues: ["--base-directory", "--search-path", "--ignore-file"],
    patterns: 1,
    permute: true,
  },
  // `-L` with `-R` follows links below the folder out of the workspace (audit A-6); each alone does not.
  ls: {
    anyOption: true,
    check: (args) => !(hasOption(args, "R", ["--recursive"]) && hasOption(args, "L", ["--dereference"])),
  },
  eza: {
    anyOption: true,
    check: (args) => !(hasOption(args, "RT", ["--recurse", "--tree"]) && hasOption(args, "X", ["--dereference"])),
  },
  tree: {
    flags: [
      ..."adfixpsugDhFqNQrtcCnAS".split("").map((c) => `-${c}`),
      "--noreport",
      "--dirsfirst",
      "--gitignore",
      "--du",
      "--prune",
      "--si",
      "-J",
    ],
    values: ["-I", "-P", "--charset", "--sort"],
    numberValues: ["-L", "--filelimit"],
  },
  pwd: { flags: ["-L", "-P"], operands: "none" },
  echo: { anyOption: true, operands: "text" },
  printf: { operands: "text", check: (args) => !args.some((w) => w.value === "-v") },
  // Not `-r`: it follows links below the folders (audit A-6). Folder operands read the files directly inside them,
  // following links too, so only files are judged as read-only.
  diff: {
    fileOperands: true,
    flags: [
      ..."ucqNwbBiyatTps".split("").map((c) => `-${c}`),
      "--brief",
      "--new-file",
      "--ignore-all-space",
      "--ignore-space-change",
      "--ignore-blank-lines",
      "--ignore-case",
      "--side-by-side",
      "--text",
      "--report-identical-files",
      "--strip-trailing-cr",
      "--minimal",
    ],
    values: ["-x", "-I", "--exclude", "--label", "--ignore-matching-lines"],
    numberValues: ["-U", "-C", "-W", "--width"],
    pathValues: ["-X", "--exclude-from", "--from-file", "--to-file"],
    optional: ["--unified", "--context", "--color"],
  },
  cmp: {
    flags: ["-b", "-l", "-s", "--print-bytes", "--verbose", "--silent", "--quiet"],
    values: ["-i"],
    numberValues: ["-n"],
  },
  file: {
    flags: [..."bihLzksNnpr".split("").map((c) => `-${c}`), "--mime", "--mime-type", "--mime-encoding", "--brief"],
    values: ["-e", "-F"],
    pathValues: ["-m", "-f"],
  },
  stat: {
    flags: ["-L", "-t", "-x", "-s", "-r", "-n", "-q", "--dereference", "--terse", "--file-system"],
    values: ["-c", "-f", "--format", "--printf"],
  },
  du: {
    flags: [
      ..."shacbkmxS".split("").map((c) => `-${c}`),
      "--summarize",
      "--human-readable",
      "--all",
      "--total",
      "--apparent-size",
    ],
    values: ["-t", "-B", "--threshold", "--exclude", "--block-size"],
    numberValues: ["-d", "--max-depth"],
  },
  df: {
    flags: [..."hHkTilPa".split("").map((c) => `-${c}`), "--total", "--human-readable", "--local", "--all"],
    values: ["-t", "-x", "--type", "--exclude-type"],
    optional: ["--output"],
  },
  which: { flags: ["-a", "-s"], operands: "text" },
  whereis: { flags: ["-b", "-m", "-s", "-u"], operands: "text" },
  type: { flags: ["-a", "-t", "-p", "-P", "-f"], operands: "text" },
  basename: { flags: ["-a", "-z", "--multiple", "--zero"], values: ["-s", "--suffix"], operands: "text" },
  dirname: { flags: ["-z", "--zero"], operands: "text" },
  realpath: {
    flags: [
      "-e",
      "-m",
      "-s",
      "-q",
      "-z",
      "-L",
      "-P",
      "--canonicalize-existing",
      "--canonicalize-missing",
      "--no-symlinks",
      "--quiet",
      "--zero",
    ],
    pathValues: ["--relative-to", "--relative-base"],
  },
  readlink: {
    flags: [
      "-f",
      "-e",
      "-m",
      "-n",
      "-q",
      "-s",
      "-v",
      "-z",
      "--canonicalize",
      "--canonicalize-existing",
      "--canonicalize-missing",
      "--no-newline",
    ],
  },
  uname: { flags: "asnrvmpio".split("").map((c) => `-${c}`), operands: "none" },
  whoami: { operands: "none" },
  id: { flags: ["-u", "-g", "-G", "-n", "-r", "-p"], operands: "text" },
  date: {
    flags: ["-u", "-R", "--utc", "--universal", "--rfc-email"],
    values: ["-d", "--date"],
    optional: ["--iso-8601", "--rfc-3339"],
    operands: "text",
    // `date 0101…` and `date -s` set the clock; only a `+FORMAT` operand is allowed.
    check: (args) =>
      args.every((w, k) => w.value.startsWith("-") || w.value.startsWith("+") || isValueOf(args, k, ["-d", "--date"])),
  },
  cal: {
    flags: ["-y", "-m", "-3", "-j"],
    operands: "text",
    check: (args) => args.every((w) => /^-?[0-9a-z]+$/i.test(w.value)),
  },
  uptime: { flags: ["-p", "-s", "--pretty", "--since"], operands: "none" },
  free: { flags: ["-h", "-m", "-g", "-b", "-k", "-t", "-w", "--human", "--total", "--wide"], operands: "none" },
  cut: {
    flags: ["-s", "-z", "--complement", "--only-delimited"],
    values: ["-d", "-f", "-c", "-b", "--delimiter", "--fields", "--characters", "--bytes"],
  },
  tr: { flags: ["-d", "-s", "-c", "-C", "--delete", "--squeeze-repeats", "--complement"], operands: "text" },
  sha256sum: { flags: ["-b", "-t", "--binary", "--text", "--tag", "-z"] },
  sha1sum: { flags: ["-b", "-t", "--binary", "--text", "--tag", "-z"] },
  md5sum: { flags: ["-b", "-t", "--binary", "--text", "--tag", "-z"] },
  shasum: { flags: ["-b", "-t", "-0", "--binary", "--text"], values: ["-a", "--algorithm"] },
  jq: {
    flags: [
      ..."rjcsneSCMaR".split("").map((c) => `-${c}`),
      "--raw-output",
      "--join-output",
      "--compact-output",
      "--slurp",
      "--null-input",
      "--exit-status",
      "--sort-keys",
      "--tab",
      "--ascii-output",
      "--raw-input",
      "--color-output",
      "--monochrome-output",
    ],
    numberValues: ["--indent"],
    patterns: 1,
    check: (args) => jqFilterIsSafe(args) && !args.some((w) => w.value === "--arg" || w.value === "--argjson"),
  },
  git: gitReadOnly,
};

/** The paths a simple command reads, or undefined when it is not on the read-only allow-list. */
function readOnlyCommandPaths(words: readonly ShellWord[], options: ReadOnlyBashOptions): ShellRead[] | undefined {
  const first = words[0];
  if (!first || first.assignment || !isLiteral(first) || first.value.includes("/")) return undefined;
  const name = first.value;
  const args = words.slice(1);
  if (VERSION_ONLY.has(name)) return args.length === 1 && args[0]?.value === "--version" ? [] : undefined;
  if (!Object.hasOwn(READ_ONLY_COMMANDS, name)) return undefined;
  const spec = READ_ONLY_COMMANDS[name];
  if (spec === undefined) return undefined;
  return typeof spec === "function" ? spec(args, options) : readOnlyArgs(spec, args);
}

/** A word whose value a static reading cannot pin down, or that could expand to `..` (`.*`). */
function opaqueWord(word: ShellWord): boolean {
  if (word.dynamic || word.brace) return true;
  if (word.tilde && !/^~(\/|$)/.test(word.value)) return true; // `~user`
  return word.glob && word.value.split("/").some((segment) => /^\.[^/]*[*?[]/.test(segment));
}

export interface ReadOnlyBashOptions {
  /**
   * True when `dir` (as written) is the working directory itself. `cd <it>` changes nothing, so it is skipped and
   * relative paths still mean what they say. Any other `cd` makes the line not read-only: what follows it would be
   * judged against the wrong directory.
   */
  isWorkingDirectory?: (dir: string) => boolean;
  /**
   * What bash makes of a glob word (`expandShellGlob`): the matching paths, `[]` when none matches. Without it, or
   * when it answers undefined, a line with a glob after the command name is not read-only: `cat k*` reads whatever
   * matches, a link out of the workspace or a secret included (security audit A-6, A-7).
   */
  expandGlob?: (pattern: string) => string[] | undefined;
}

/** The words with globs replaced by what they expand to; undefined when an expansion is not known. */
function expandGlobWords(words: readonly ShellWord[], options: ReadOnlyBashOptions): ShellWord[] | undefined {
  const out: ShellWord[] = [];
  for (const [k, word] of words.entries()) {
    if (!word.glob || k === 0) {
      out.push(word);
      continue;
    }
    const matches = options.expandGlob?.(word.value);
    if (matches === undefined) return undefined;
    // No match: bash passes the word as it is.
    if (matches.length === 0) out.push({ ...word, glob: false });
    else out.push(...matches.map((match) => plainWord(match)));
  }
  return out;
}

/**
 * The paths a shell line reads when every simple command is on the read-only allow-list, else undefined. Used by
 * plan mode, and by Ask / Accept-edits for lines that read inside the workspace only. Lines that need a closer look
 * (`splitBashCommand(...).alwaysAsk`) are never read-only.
 */
export function readOnlyBashReads(command: string, options: ReadOnlyBashOptions = {}): ShellRead[] | undefined {
  // Bounded work before anyone is asked: a huge line is not judged (security audit A-11).
  if (command.length > MAX_READ_ONLY_COMMAND_CHARS) return undefined;
  const analysis = splitBashCommand(command);
  if (analysis.segments.length === 0 || analysis.alwaysAsk) return undefined;
  // Many commands work on the working directory when they name no path (`ls`, `rg x`, `git status`).
  const reads: ShellRead[] = [{ path: "." }];
  for (const segment of analysis.segments) {
    const parsed = shellWords(segment)?.filter((w) => !w.redirect);
    if (!parsed || parsed.length === 0 || parsed.some((w) => w.paren || opaqueWord(w))) return undefined;
    const words = expandGlobWords(parsed, options);
    if (words === undefined) return undefined;
    // Models like to start with `cd <the workspace> && …`, which is a no-op here.
    const [first, target] = words;
    if (words.length === 2 && first?.value === "cd" && target && options.isWorkingDirectory?.(target.value)) continue;
    if (words.length > MAX_SHELL_READS) return undefined;
    const found = readOnlyCommandPaths(words, options);
    if (found === undefined) return undefined;
    reads.push(...found);
    if (reads.length > MAX_SHELL_READS) return undefined;
  }
  return reads;
}

/** A read-only line longer than this is not judged: it asks (audit A-11). */
const MAX_READ_ONLY_COMMAND_CHARS = 16 * 1024;
/** A read-only line that names more paths than this asks (audit A-11). */
const MAX_SHELL_READS = 256;

/** `readOnlyBashReads`, paths only. */
export function readOnlyBashPaths(command: string, options: ReadOnlyBashOptions = {}): string[] | undefined {
  return readOnlyBashReads(command, options)?.map((read) => read.path);
}

/**
 * True when every simple command of the line is on the read-only allow-list, judged on its structure: a glob is
 * taken as written. Decisions go through `createApprovalRequest`, which expands globs and looks at folders.
 */
export function isReadOnlyBash(command: string): boolean {
  return readOnlyBashPaths(command, { expandGlob: () => [] }) !== undefined;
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
  /**
   * `edit` / `write`: the file that would change. `read` / `grep` / `find` / `ls`: the path read. The real path
   * when symbolic links were resolved (`RequestContext.realPath`).
   */
  path?: PathInfo;
  /** The path as written, when a symbolic link makes it differ from `path` in a way that can matter. */
  textPath?: PathInfo;
  /** `bash` / `powershell`: the command line. */
  command?: string;
  shell?: "bash" | "powershell";
  /** The paths a read-only shell line reads (undefined when the line is not read-only). */
  shellReads?: ResolvedPath[];
  /** `web_fetch`: the address. */
  url?: UrlInfo;
  /** MCP tools: where the call goes. */
  mcp?: { server: string; tool: string };
  /** `read_mcp_resource`: the URI, and whether the server listed it in this session (audit A-10). */
  resource?: { uri: string; listed: boolean };
}

export interface RequestContext extends PathContext {
  annotations?: ToolAnnotations;
  /** `urlKey` forms of URLs seen in user messages and search results. */
  seenUrlKeys?: ReadonlySet<string>;
  /** Authoritative server/tool split for an MCP tool, when known. */
  mcp?: { server: string; tool: string };
  /** `mcpResourceKey`s of the resources `list_mcp_resources` returned in this session. */
  listedMcpResources?: ReadonlySet<string>;
}

function stringField(input: unknown, key: string): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/** `ctx` with `realPath` answering each path once (a line may name the same file many times, audit A-11). */
function withMemoizedRealPath<T extends PathContext>(ctx: T): T {
  const realPath = ctx.realPath;
  if (realPath === undefined) return ctx;
  const memo = new Map<string, string | undefined>();
  return {
    ...ctx,
    realPath: (p: string) => {
      if (!memo.has(p)) memo.set(p, realPath(p));
      return memo.get(p);
    },
  };
}

/** How a read-only shell line is judged in `ctx`: `cd` to the working directory, globs expanded on its disk. */
function shellReadOptions(ctx: PathContext): ReadOnlyBashOptions {
  const style = pathStyleOf(ctx.cwd);
  const realOf = guardedRealPath(ctx);
  const real = (p: string) => normalizePath(realOf(p) ?? p, style);
  const cwd = real(ctx.cwd);
  const isWorkingDirectory = (dir: string) => real(resolveToolPath(dir, ctx.cwd, ctx.home)) === cwd;
  const fs = guardedFs(ctx);
  const home = normalizePath(ctx.home, style);
  if (fs === undefined) return { isWorkingDirectory };
  const expandGlob = (pattern: string) =>
    expandShellGlob(pattern.startsWith("~/") ? `${home}/${pattern.slice(2)}` : pattern, ctx.cwd, fs);
  return { isWorkingDirectory, expandGlob };
}

/** Builds the request for a tool call from its raw arguments. */
export function createApprovalRequest(
  call: { toolCallId: ToolCallId; parentToolCallId?: ToolCallId; toolName: string; input: unknown },
  ctx: RequestContext,
): ApprovalRequest {
  const toolClass = classifyTool(call.toolName, ctx.annotations);
  ctx = withMemoizedRealPath(ctx);
  const request: ApprovalRequest = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    input: call.input,
    toolClass,
  };
  if (call.parentToolCallId !== undefined) request.parentToolCallId = call.parentToolCallId;
  if (ctx.annotations !== undefined) request.annotations = ctx.annotations;
  const setPath = (raw: string, access: PathAccess) => {
    const resolved = resolvePathArgument(raw, ctx, access);
    request.path = resolved.path;
    if (resolved.textPath !== undefined) request.textPath = resolved.textPath;
  };
  if (toolClass === "edit") {
    const path = stringField(call.input, "path");
    if (path !== undefined && path !== "") setPath(path, "write");
  } else if (toolClass === "readOnly" && READ_PATH_TOOLS.has(call.toolName)) {
    const resolved = resolveReadTool(call.toolName, call.input, ctx);
    if (resolved !== undefined) {
      request.path = resolved.path;
      if (resolved.textPath !== undefined) request.textPath = resolved.textPath;
    }
  } else if (toolClass === "shell") {
    const command = stringField(call.input, "command");
    if (command !== undefined) request.command = command;
    request.shell = call.toolName === "powershell" ? "powershell" : "bash";
    const reads =
      command !== undefined && request.shell === "bash" ? readOnlyBashReads(command, shellReadOptions(ctx)) : undefined;
    const resolved = reads === undefined ? undefined : resolveShellReads(reads, ctx);
    if (resolved !== undefined) request.shellReads = resolved;
  } else if (toolClass === "webFetch") {
    const url = stringField(call.input, "url");
    const info = url === undefined ? undefined : describeUrl(url, ctx.seenUrlKeys);
    if (info !== undefined) request.url = info;
  }
  const mcp = ctx.mcp ?? parseMcpToolName(call.toolName);
  if (mcp !== undefined && (toolClass === "mcpOther" || toolClass === "mcpReadOnly")) request.mcp = mcp;
  if (call.toolName === READ_MCP_RESOURCE_TOOL) {
    const server = stringField(call.input, "server") ?? "";
    const uri = stringField(call.input, "uri") ?? "";
    // Rules for the server cover its resources.
    if (server !== "") request.mcp = { server, tool: call.toolName };
    request.resource = { uri, listed: ctx.listedMcpResources?.has(mcpResourceKey(server, uri)) === true };
  }
  return request;
}

export type RuleScope = "session" | "workspace" | "user";
export type RuleEffect = "allow" | "deny";

/** Tools a path rule can name. Without `tools`, a path rule covers `edit` and `write`. */
export type PathRuleTool = "edit" | "write" | "read" | "grep" | "find" | "ls";
/** The read tools, as a path rule lists them ("allow reads under this folder"). */
export const READ_RULE_TOOLS: readonly PathRuleTool[] = ["read", "grep", "find", "ls"];

export type RuleMatcher =
  /** Every call of one tool. */
  | { kind: "tool"; toolName: string }
  /** A shell command line (or simple command) that is exactly this text. */
  | { kind: "bashExact"; command: string }
  /** Simple commands that are this text, or this text followed by more arguments. */
  | { kind: "bashPrefix"; prefix: string }
  /**
   * Files matching a glob (absolute, or relative to the workspace folder). Without `tools`: `edit` / `write`. A
   * rule for read tools must name them.
   */
  | { kind: "path"; glob: string; tools?: readonly PathRuleTool[] }
  | { kind: "mcpServer"; server: string }
  | { kind: "mcpTool"; server: string; tool: string }
  /**
   * `web_fetch` on a host or any of its subdomains. With `exactHost`, that host only; with `pathPrefix`, only paths
   * that start with it. What "allow" offers is the host and the folder of the page (security audit 2026-12-03, C-5:
   * a rule for `docs.example.com` let `x9f3.docs.example.com/?leak=…` through).
   */
  | { kind: "webDomain"; domain: string; exactHost?: boolean; pathPrefix?: string };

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
  /**
   * Ask and Accept-edits modes let read-only shell commands run when everything they read is inside the workspace
   * and not protected. Default true.
   */
  readOnlyShell?: boolean;
  /** `web_search` runs without asking. Default false (security audit A-14): each search asks. */
  autoApproveWebSearch?: boolean;
  /**
   * How many more `web_fetch` calls of URLs seen in search results or user messages may run without asking in this
   * run. Undefined: no limit. Choosing which listed pages to open can carry information out a few bits at a time,
   * so a run gets a budget (security audit 2026-12-03, A-14).
   */
  seenUrlFetchBudget?: number;
  /**
   * `web_fetch` to local or private addresses: refuse, ask every time (in every mode), or treat like
   * any other address. Default "never".
   */
  localFetch?: "never" | "ask" | "always";
  /**
   * A call that may change what is on disk (`mayChangeDisk`) was allowed and has not finished yet: Pi judges every
   * call of an assistant message before it runs any of them, so what the disk shows now may not be what this call
   * meets. Nothing is then allowed on the strength of the disk (`batchChange`; security review 2026-12-08).
   */
  diskUnsettled?: boolean;
}

export interface ApprovalPolicy {
  mode: PermissionMode;
  rules: readonly ApprovalRule[];
  /** VS Code workspace trust. When false, nothing beyond reads inside the workspace is ever auto-approved. */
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
  /** Ask / Accept-edits: a shell line that only reads inside the workspace. */
  | "readOnlyShell"
  | "untrustedWorkspace"
  | "autoMode"
  | "allowRule"
  | "acceptEdits"
  | "protectedPath"
  | "outsideWorkspace"
  /** A symbolic link leads somewhere the written path does not show, and that changes the answer. */
  | "linkedPath"
  | "complexCommand"
  | "webSearch"
  | "urlSeen"
  | "urlUnseen"
  /** This run already opened many pages without asking (`ApprovalFlags.seenUrlFetchBudget`). */
  | "fetchLimit"
  /**
   * The call would be allowed on what the disk shows, but an earlier call that may change it has not run yet
   * (`ApprovalFlags.diskUnsettled`).
   */
  | "batchChange"
  | "privateAddress"
  | "invalidRequest"
  /** A Windows network or device path outside the workspace folders (audit B-1). */
  | "networkPath"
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
  const value = trimBlanks(text);
  if (matcher.kind === "bashExact") return value === trimBlanks(matcher.command);
  if (matcher.kind === "bashPrefix") {
    const prefix = trimBlanks(matcher.prefix);
    return prefix !== "" && (value === prefix || value.startsWith(`${prefix} `) || value.startsWith(`${prefix}\t`));
  }
  return false;
}

/**
 * An allow rule covers one simple command: its text matches, and the command reads as words the same way the line
 * was split (a cross-check of the two lexers; a disagreement asks).
 */
function allowCovers(matcher: RuleMatcher, segment: string): boolean {
  if (!commandMatches(matcher, segment) || shellWords(segment) === undefined) return false;
  // A prefix rule covers further arguments, but not the options that turn the command into another one.
  return matcher.kind !== "bashPrefix" || prefixRuleCovers(matcher.prefix, segment);
}

function domainMatches(domain: string, host: string): boolean {
  const d = domain.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
  const h = host.toLowerCase();
  return d !== "" && (h === d || h.endsWith(`.${d}`));
}

function pathRuleMatches(
  rule: ApprovalRule,
  m: { glob: string; tools?: readonly PathRuleTool[] },
  request: ApprovalRequest,
): boolean {
  const path = request.path;
  if (path === undefined) return false;
  const isRead = request.toolClass === "readOnly" && READ_PATH_TOOLS.has(request.toolName);
  if (request.toolClass !== "edit" && !isRead) return false;
  const tools: readonly string[] = m.tools ?? ["edit", "write"];
  if (!tools.includes(request.toolName)) return false;
  // Deny rules match loosely (case-insensitive, and folded); allow rules only as strictly as the file system does.
  const deny = rule.effect === "deny";
  const caseInsensitive = deny || pathStyleOf(path.absolute) === "win32";
  const matches = (info: PathInfo) =>
    matchPathGlob(m.glob, info, caseInsensitive) || (deny && matchesFolded([m.glob], info));
  if (matches(path)) return true;
  // `grep` / `find` / `ls` name a folder: `dir/**` covers the folder itself.
  if (!isRead) return false;
  const folder: PathInfo = { ...path, absolute: `${path.absolute.replace(/\/$/, "")}/` };
  if (path.workspaceRelative !== undefined) folder.workspaceRelative = `${path.workspaceRelative}/`;
  return matches(folder);
}

/**
 * Does the rule apply to the whole request?
 *
 * Shell matchers are asymmetric. A deny rule applies when the full line or any command the line runs matches
 * (`shellDenyMatch`, which also sees through quoting, extra spaces and wrappers such as `env` or `sh -c`). An
 * allow rule applies only when the line needs no closer look (`alwaysAsk` is false) and the full line, or every
 * simple command, matches as written. `decide()` additionally lets several allow rules cover one line together.
 */
export function matchRule(rule: ApprovalRule, request: ApprovalRequest): boolean {
  const m = rule.match;
  switch (m.kind) {
    case "tool":
      return request.toolName === m.toolName;
    case "bashExact":
    case "bashPrefix": {
      if (request.toolClass !== "shell" || request.command === undefined) return false;
      if (rule.effect === "deny") return shellDenyMatch(m, request.command) === "match";
      const analysis = splitBashCommand(request.command);
      if (analysis.alwaysAsk || analysis.segments.length === 0) return false;
      if (m.kind === "bashExact" && commandMatches(m, request.command)) return true;
      return analysis.segments.every((s) => allowCovers(m, s));
    }
    case "path":
      return pathRuleMatches(rule, m, request);
    case "mcpServer":
      return request.mcp !== undefined && request.mcp.server === m.server;
    case "mcpTool":
      return request.mcp !== undefined && request.mcp.server === m.server && request.mcp.tool === m.tool;
    case "webDomain":
      return request.toolClass === "webFetch" && request.url !== undefined && webRuleMatches(m, request.url);
  }
}

function webRuleMatches(m: Extract<RuleMatcher, { kind: "webDomain" }>, url: UrlInfo): boolean {
  if (
    m.exactHost === true ? url.host.toLowerCase() !== m.domain.trim().toLowerCase() : !domainMatches(m.domain, url.host)
  ) {
    return false;
  }
  if (m.pathPrefix === undefined) return true;
  let path: string;
  try {
    path = new URL(url.href).pathname;
  } catch {
    return false;
  }
  return path.startsWith(m.pathPrefix);
}

/** The folder of a URL's path, for a page rule: `/guide/install` gives `/guide/`. */
function pageFolder(href: string): string {
  try {
    const path = new URL(href).pathname;
    return path.slice(0, path.lastIndexOf("/") + 1) || "/";
  } catch {
    return "/";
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
      (r) => (r.match.kind === "bashExact" || r.match.kind === "bashPrefix") && allowCovers(r.match, segment),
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

/** Reads that leave the workspace or touch a secret: the code to ask with, or undefined when every path is fine. */
function readScopeProblem(paths: readonly (PathInfo | undefined)[]): "protectedPath" | "outsideWorkspace" | undefined {
  if (paths.some((p) => p?.isProtected === true)) return "protectedPath";
  if (paths.some((p) => p !== undefined && !p.insideWorkspace)) return "outsideWorkspace";
  return undefined;
}

/**
 * Decides one tool call. Pure: the same request and policy always give the same decision.
 *
 * When a symbolic link makes the real path differ from the written one (`request.textPath`), the real path decides
 * (workspace membership, protection, path rules), and the written path is judged as well: a refusal of either
 * wins; a link that leads out of what the written path would allow asks (`linkedPath`); and so does a written path
 * that is protected (writing `.git/hooks/x` through a link still changes what git runs).
 */
export function decide(request: ApprovalRequest, policy: ApprovalPolicy): Decision {
  const decision = decideWithLinks(request, policy);
  return policy.flags?.diskUnsettled === true && restsOnDisk(decision, request) ? ask("batchChange") : decision;
}

/**
 * The decision allows the call because of what is on disk: a read's or an edit's path (links, the folders a search
 * reaches, the names a glob expands to) or a path rule matching it. Auto mode allows without looking.
 */
function restsOnDisk(decision: Decision, request: ApprovalRequest): boolean {
  if (decision.action !== "allow") return false;
  switch (decision.code) {
    case "readOnly":
      return READ_PATH_TOOLS.has(request.toolName);
    case "readOnlyShell":
    case "planReadOnlyShell":
    case "acceptEdits":
      return true;
    case "allowRule":
      return (decision.rules ?? []).some((rule) => rule.match.kind === "path");
    default:
      return false;
  }
}

function decideWithLinks(request: ApprovalRequest, policy: ApprovalPolicy): Decision {
  const real = decideOne(request, policy);
  const textPath = request.textPath;
  if (textPath === undefined) return real;
  const text = decideOne({ ...request, path: textPath }, policy);
  if (real.action === "deny") return real;
  if (text.action === "deny") return text;
  if (real.action === "ask" && text.action === "allow") return ask("linkedPath");
  if (real.action === "allow" && text.action === "ask" && textPath.isProtected) return ask("linkedPath");
  return real;
}

function decideOne(request: ApprovalRequest, policy: ApprovalPolicy): Decision {
  const cls = request.toolClass;
  const flags = policy.flags ?? {};
  const trustedAuto = policy.mode === "auto" && policy.workspaceTrusted;

  // 1. Deny rules win in every mode. A shell line that cannot be judged against a deny rule never runs unasked.
  let unjudgedShell = false;
  for (const rule of policy.rules) {
    if (rule.effect !== "deny") continue;
    const m = rule.match;
    if (m.kind === "bashExact" || m.kind === "bashPrefix") {
      if (request.toolClass !== "shell" || request.command === undefined) continue;
      const found = shellDenyMatch(m, request.command);
      if (found === "match") return deny("denyRule", denyRuleReason(request), rule);
      if (found === "unknown") unjudgedShell = true;
    } else if (matchRule(rule, request)) {
      return deny("denyRule", denyRuleReason(request), rule);
    }
  }
  const decision = decideAfterDenyRules(request, policy, cls, flags, trustedAuto);
  return unjudgedShell && decision.action === "allow" ? ask("complexCommand") : decision;
}

function decideAfterDenyRules(
  request: ApprovalRequest,
  policy: ApprovalPolicy,
  cls: ToolClass,
  flags: ApprovalFlags,
  trustedAuto: boolean,
): Decision {
  const rules = allowRules(policy);
  const matching = () => rules.filter((r) => matchRule(r, request));

  // A file tool on a network or device path outside the workspace: refused in every mode, untouched (audit B-1).
  if ((cls === "edit" || (cls === "readOnly" && READ_PATH_TOOLS.has(request.toolName))) && request.path?.remote) {
    return deny("networkPath", DENY_TEXT.networkPath);
  }

  // Reads: free inside the workspace; outside it or on a secret they ask (auto mode is Pi's native behavior).
  if (cls === "readOnly" && READ_PATH_TOOLS.has(request.toolName)) {
    if (trustedAuto) return allow("autoMode");
    const problem = readScopeProblem([request.path]);
    if (problem === undefined) return allow("readOnly");
    if (problem === "protectedPath" || !policy.workspaceTrusted) return ask(problem);
    const matched = matching();
    return matched.length > 0 ? allow("allowRule", matched) : ask(problem);
  }
  if (cls === "readOnly" && READ_ONLY_TOOLS.has(request.toolName)) return allow("readOnly");
  // A URI sent to an MCP server: like a tool that says it only reads, and only for a URI the server listed.
  if (request.toolName === READ_MCP_RESOURCE_TOOL) {
    if (trustedAuto) return allow("autoMode");
    if (!policy.workspaceTrusted) return ask("untrustedWorkspace");
    if (policy.mode === "plan") return ask("default");
    const matched = matching();
    if (matched.length > 0) return allow("allowRule", matched);
    return request.resource?.listed === true ? allow("readOnly") : ask("default");
  }
  // Read-only by hints only (MCP and extension tools): the hints are not verified, so they never decide in plan
  // mode or in an untrusted workspace.
  if (cls === "readOnly" || cls === "mcpReadOnly") {
    if (trustedAuto) return allow("autoMode");
    if (!policy.workspaceTrusted) return ask("untrustedWorkspace");
    if (policy.mode === "plan") return ask("default");
    return allow("readOnly");
  }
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
      const reads =
        flags.planAllowsReadOnlyShell !== false && request.shell !== "powershell" ? request.shellReads : undefined;
      if (reads === undefined) return deny("planMode", planModeReason(request));
      // The real path decides; a written path that names a secret still asks.
      const problem = readScopeProblem(
        reads.flatMap((r) => [r.path, r.textPath?.isProtected === true ? r.textPath : undefined]),
      );
      if (problem !== undefined) return ask(problem);
      return policy.workspaceTrusted ? allow("planReadOnlyShell") : ask("untrustedWorkspace");
    }
    if (cls === "edit" || cls === "mcpOther" || cls === "unknown") {
      // A tool that calls itself read-only may still be one: ask rather than refuse.
      const hinted = request.annotations?.readOnlyHint === true && request.annotations.destructiveHint !== true;
      return hinted && cls !== "edit" ? ask("default") : deny("planMode", planModeReason(request));
    }
  }
  if (!policy.workspaceTrusted) return ask("untrustedWorkspace");

  // 3. Allow rules and 4. mode defaults.
  if (policy.mode === "auto") return allow("autoMode");

  switch (cls) {
    case "webSearch": {
      if (flags.autoApproveWebSearch === true) return allow("webSearch");
      const matched = matching();
      return matched.length > 0 ? allow("allowRule", matched) : ask("default");
    }
    case "webFetch": {
      if (request.url?.seen === true) {
        const budget = flags.seenUrlFetchBudget;
        return budget !== undefined && budget <= 0 ? ask("fetchLimit") : allow("urlSeen");
      }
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
      // A line that only reads (plan mode's judgement: every command on the read-only allow-list) runs without
      // asking while everything it reads stays inside the workspace and off the secrets. Local models start most
      // tasks with `ls` (maintainer's decision, 2026-12-03).
      const reads = flags.readOnlyShell !== false && request.shell !== "powershell" ? request.shellReads : undefined;
      if (reads !== undefined) {
        const problem = readScopeProblem(
          reads.flatMap((r) => [r.path, r.textPath?.isProtected === true ? r.textPath : undefined]),
        );
        return problem === undefined ? allow("readOnlyShell") : ask(problem);
      }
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
// Calls that change the disk under the rest of their batch (security review 2026-12-08)
// ---------------------------------------------------------------------------------------------

/** Files whose content decides what a recursive search skips, and git's marker of a repository. */
const SEARCH_RULE_NAMES = new Set([".gitignore", ".ignore", ".rgignore"]);

/** The path names a judgement reads the content or presence of: an ignore file, or anything in or named `.git`. */
function changesSearchRules(absolute: string): boolean {
  const names = foldName(absolute).split("/");
  return SEARCH_RULE_NAMES.has(names.at(-1) ?? "") || names.includes(".git");
}

/**
 * May this call, once allowed, change what a later judgement reads on disk? Pi judges every call of an assistant
 * message before it runs any of them, then runs them together, so a later call of the same message must not be
 * allowed on what the disk showed before this one ran (`ApprovalFlags.diskUnsettled`).
 *
 * Reads, searches, web tools and orchestrators (their own calls are judged one by one) change nothing, and neither
 * does a shell line that is read-only. A built-in `edit` or `write` changes one file's content, which matters only
 * for an ignore file or inside `.git` (links and folders it cannot create). Any other shell line and any other tool
 * (extension or MCP) may change anything. The bridge and the host use the same answer.
 */
export function mayChangeDisk(toolName: string, input: unknown, ctx?: PathContext): boolean {
  if (READ_ONLY_TOOLS.has(toolName) || ORCHESTRATOR_TOOLS.has(toolName)) return false;
  if (toolName === WEB_SEARCH_TOOL || toolName === WEB_FETCH_TOOL) return false;
  if (toolName === "bash") {
    const command = stringField(input, "command");
    if (command === undefined) return true;
    return readOnlyBashReads(command, ctx === undefined ? {} : shellReadOptions(ctx)) === undefined;
  }
  if (EDIT_TOOLS.has(toolName)) {
    const raw = stringField(input, "path");
    if (raw === undefined || raw === "") return true;
    if (ctx === undefined) return changesSearchRules(normalizePath(raw.replace(/\\/g, "/")));
    const absolute = resolveToolPath(raw, ctx.cwd, ctx.home);
    const real = ctx.realPath === undefined ? absolute : guardedRealPath(ctx)(absolute);
    return real === undefined || changesSearchRules(absolute) || changesSearchRules(normalizePath(real));
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// The bridge's own policy (shared so the host can tell when a call should have been gated)
// ---------------------------------------------------------------------------------------------

/**
 * Would the bridge, configured with `autoAllow`, let the call run without asking the host? `builtin` says whether
 * Pi itself provides the tool (an extension's own `read` is always gated); `scope` holds the workspace folders the
 * bridge was given. Hints never let a call pass in the bridge: the host decides those (they depend on the mode).
 */
export function bridgeAutoAllows(
  autoAllow: "readOnly" | "nonWrites" | "all",
  toolName: string,
  builtin: boolean,
  input: unknown,
  scope: ReadScope | undefined,
  /** False while a call that may change the disk was allowed and has not finished (`mayChangeDisk`). */
  diskSettled = true,
): boolean {
  if (autoAllow === "all") return true;
  if (autoAllow === "nonWrites") return !EDIT_TOOLS.has(toolName);
  if (autoAllow !== "readOnly" || !builtin || !BRIDGE_READ_ONLY_TOOLS.has(toolName)) return false;
  if (READ_PATH_TOOLS.has(toolName)) {
    return diskSettled && scope !== undefined && readStaysInScope(toolName, input, scope);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Model-facing refusal texts (English only: the model reads these, not the user)
// ---------------------------------------------------------------------------------------------

const DENY_TEXT = {
  invalidUrl: "Blocked: web_fetch only accepts http and https URLs.",
  networkPath:
    "Blocked: network and device paths (\\\\server\\share, \\\\?\\…) outside the workspace are not opened. Ask the user to copy the file into the workspace.",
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
  | "rule.readPath"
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
        text: `commands starting with: ${match.prefix} (with any further arguments and options)`,
      };
    case "path":
      return match.tools !== undefined &&
        match.tools.length > 0 &&
        match.tools.every((tool) => READ_RULE_TOOLS.includes(tool))
        ? { key: "rule.readPath", params: { glob: match.glob }, text: `reads under ${match.glob}` }
        : { key: "rule.path", params: { glob: match.glob }, text: `edits to ${match.glob}` };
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
      return match.exactHost === true || match.pathPrefix !== undefined
        ? {
            key: "rule.webDomain",
            params: { domain: `${match.domain}${match.pathPrefix ?? ""}` },
            text: `fetching pages under ${match.domain}${match.pathPrefix ?? "/"}`,
          }
        : { key: "rule.webDomain", params: { domain: match.domain }, text: `fetching pages from ${match.domain}` };
  }
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));

/**
 * What a prefix rule (`<cli> <subcommand>`, or a whole test runner) may cover, per CLI (security audit A-12, security
 * review 2026-12-08). A prefix rule covers the command with any further arguments, so it is offered only for
 * subcommands whose arguments cannot run another program or write somewhere else except through the options listed
 * here; a command that uses one of those options, or another subcommand (a rule stored before this list), is never
 * covered: it asks.
 */
interface PrefixCli {
  /** Subcommands a prefix rule is offered for and covers. Absent: the CLI itself (test runners, linters). */
  subcommands?: ReadonlySet<string>;
  /** Short option letters a covered command must not use before `--`; per subcommand for git. */
  short?: string | Readonly<Record<string, string>>;
  /** Long option names a covered command must not use, besides `PREFIX_UNSAFE_LONG`. */
  long?: readonly string[];
  /** Options are long names after a single `-` (`go test -exec x`), compared as written. */
  singleDashLong?: boolean;
  /** Before `--`, no other option: npm reads every other `--name=value` as its own configuration. */
  onlyOptions?: ReadonlySet<string>;
}

/**
 * Long options no prefix rule covers, compared by name (before `=`, any case): they name a program to run, a file to
 * write or read instead of the usual one, another directory, configuration or repository, or a pager.
 */
const PREFIX_UNSAFE_LONG: ReadonlySet<string> = new Set([
  "out",
  "output",
  "output-file",
  "outputfile",
  "output-dir",
  "output-directory",
  "output-path",
  "outfile",
  "out-file",
  "outdir",
  "out-dir",
  "declaration-dir",
  "declarationdir",
  "tsbuildinfofile",
  "result-log",
  "target-dir",
  "build-path",
  "scratch-path",
  "coverage-dir",
  "coveragedirectory",
  "open-files-in-pager",
  "pager",
  "upload-pack",
  "receive-pack",
  "exec",
  "exec-path",
  "extcmd",
  "tool",
  "toolexec",
  "script-shell",
  "node-options",
  "shell",
  "config",
  "config-file",
  "config-env",
  "userconfig",
  "globalconfig",
  "npmrc",
  "settings",
  "settings-file",
  "build-file",
  "init-script",
  "kubeconfig",
  "server",
  "prefix",
  "cwd",
  "dir",
  "rootdir",
  "project",
  "project-dir",
  "package-path",
  "manifest-path",
  "git-dir",
  "work-tree",
  "no-index",
  "contents",
  "template",
  "file",
]);
/** Option names that start like these (`--junitxml`, `--coverage.reportsDirectory`) are unsafe too. */
const PREFIX_UNSAFE_LONG_START = /^(?:junit|coverage\.)/i;

const PACKAGE_SCRIPTS = new Set(["npm", "pnpm", "yarn", "bun"]);

const PREFIX_CLIS: Readonly<Record<string, PrefixCli>> = {
  git: {
    subcommands: words(
      "status log show diff grep blame branch ls-files ls-tree rev-parse describe shortlog show-ref add commit stash switch tag mv",
    ),
    // `git grep -O<cmd>` opens the files with a command; `-F <file>` and `-t <file>` read a message from any file;
    // `tag -u <key>` signs. Not on the list, so never covered: ls-remote/fetch/clone (`--upload-pack`), rebase and
    // difftool (`-x`), bisect (`run`), archive (`--exec`), submodule (`foreach`), config, push, ...
    short: { grep: "O", commit: "Ft", tag: "Fu" },
  },
  npm: {
    subcommands: words("test run ls list outdated why explain"),
    onlyOptions: words("-s --silent -q --quiet --if-present --workspaces --ws -w --workspace --include-workspace-root"),
  },
  pnpm: { subcommands: words("test run ls list outdated why") },
  yarn: { subcommands: words("test run list why outdated") },
  bun: { subcommands: words("test run"), short: "r", long: ["preload"] },
  cargo: { subcommands: words("build check test clippy fmt doc bench run tree metadata"), short: "ZC" },
  go: {
    subcommands: words("build test vet list fmt version doc"),
    singleDashLong: true,
    long: [
      "exec",
      "toolexec",
      "vettool",
      "o",
      "C",
      "modfile",
      "overlay",
      "ldflags",
      "gcflags",
      "asmflags",
      "gccgoflags",
      "compiler",
      "pkgdir",
      "coverprofile",
      "cpuprofile",
      "memprofile",
      "blockprofile",
      "mutexprofile",
      "trace",
      "outputdir",
    ],
  },
  uv: { subcommands: words("lock tree"), long: ["directory"] },
  poetry: { subcommands: words("check show"), short: "CP", long: ["directory"] },
  dotnet: { subcommands: words("build test"), short: "o" },
  gradle: { subcommands: words("build test check"), short: "Ipcb" },
  mvn: { subcommands: words("compile test package verify"), short: "fs", long: ["global-settings"] },
  deno: { subcommands: words("test check lint fmt"), short: "c" },
  docker: { subcommands: words("ps images logs inspect version info"), short: "H", long: ["host", "context"] },
  kubectl: { subcommands: words("version describe logs explain api-resources"), short: "s", long: ["token"] },
  swift: { subcommands: words("build test") },
  // Test runners, type checkers and linters: offered as the whole CLI.
  pytest: { short: "oc", long: ["basetemp", "rootdir"] },
  vitest: { short: "c", long: ["root"] },
  jest: { short: "c", long: ["root"] },
  tsc: { short: "p" },
  eslint: { short: "oc" },
  ruff: {},
  mypy: {},
  phpunit: { short: "c", long: ["configuration", "bootstrap"] },
  rspec: { short: "or", long: ["require"] },
};
// `make` and `just` are not here: any target runs the recipe file, and extra arguments can set variables such as
// SHELL (security audit A-12). They are offered as exact rules only.

/**
 * Does a prefix rule cover `segment` (one simple command that starts with `prefix`)? Not when it uses an option
 * `PREFIX_CLIS` refuses for its CLI, nor when a word after the prefix could expand to one (a parameter expansion,
 * or a glob or brace word that starts with a wildcard: a file named like an option matches it). Commands of other
 * CLIs are covered as before.
 */
function prefixRuleCovers(prefix: string, segment: string): boolean {
  const all = shellWords(segment);
  const first = all?.[0];
  if (all === undefined || first === undefined) return false;
  const cli = commandName(first.value);
  const spec = Object.hasOwn(PREFIX_CLIS, cli) ? PREFIX_CLIS[cli] : undefined;
  if (spec === undefined) return true;
  const sub = spec.subcommands !== undefined ? all[1]?.value : undefined;
  if (spec.subcommands !== undefined && (sub === undefined || !spec.subcommands.has(sub))) return false;
  const rest = all.slice(trimBlanks(prefix).split(/[ \t]+/).length);
  const short = typeof spec.short === "string" ? spec.short : sub !== undefined ? spec.short?.[sub] : undefined;
  let options = true;
  for (const word of rest) {
    if (word.dynamic || ((word.glob || word.brace) && /^[*?[{]/.test(word.value))) return false;
    const v = word.value;
    if (v === "--") {
      options = false;
      continue;
    }
    if (!v.startsWith("-") || v === "-") continue;
    const long = v.startsWith("--") || spec.singleDashLong === true;
    const name = v.replace(/^--?/, "").split("=")[0] ?? "";
    if (long) {
      const lower = name.toLowerCase();
      if (PREFIX_UNSAFE_LONG.has(lower) || PREFIX_UNSAFE_LONG_START.test(lower)) return false;
      if (spec.long?.some((n) => (spec.singleDashLong === true ? n === name : n === lower))) return false;
    } else if (options && short !== undefined && [...name].some((c) => short.includes(c))) {
      return false;
    }
    if (options && spec.onlyOptions !== undefined && !spec.onlyOptions.has(v.split("=")[0] ?? "")) return false;
  }
  return true;
}

const PLAIN_WORD = /^[A-Za-z][\w:.-]*$/;

/** The prefix rule offered for one simple command, when its CLI and subcommand are on `PREFIX_CLIS`. */
function suggestBashPrefix(segment: string): string | undefined {
  const tokens = segment.split(/\s+/);
  const cli = tokens[0];
  const sub = tokens[1];
  if (cli === undefined || !Object.hasOwn(PREFIX_CLIS, cli)) return undefined;
  const spec = PREFIX_CLIS[cli];
  let prefix: string | undefined;
  if (spec?.subcommands === undefined) prefix = cli;
  else if (sub === undefined || !PLAIN_WORD.test(sub) || !spec.subcommands.has(sub)) prefix = undefined;
  else if (sub === "run" && PACKAGE_SCRIPTS.has(cli)) {
    const script = tokens[2];
    prefix = script !== undefined && PLAIN_WORD.test(script) ? `${cli} run ${script}` : undefined;
  } else prefix = `${cli} ${sub}`;
  // Never offered when it would not cover the very command it is offered for.
  return prefix !== undefined && prefixRuleCovers(prefix, segment) ? prefix : undefined;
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
  // Plan mode keeps its ceiling for everything but reads, which it allows.
  const read = request.toolClass === "readOnly" && READ_PATH_TOOLS.has(request.toolName);
  if (policy !== undefined && (!policy.workspaceTrusted || (policy.mode === "plan" && !read))) return [];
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
        matchers.push({
          kind: "webDomain",
          domain: request.url.host,
          exactHost: true,
          pathPrefix: pageFolder(request.url.href),
        });
      }
      break;
    case "unknown":
    case "webSearch":
      matchers.push({ kind: "tool", toolName: request.toolName });
      break;
    case "readOnly": {
      // A read outside the workspace: offer the folder it reads (`read`: the file's folder).
      const path = request.path;
      if (path === undefined || path.isProtected || !READ_PATH_TOOLS.has(request.toolName)) break;
      const target =
        path.workspaceRelative !== undefined && path.workspaceRelative !== "" ? path.workspaceRelative : path.absolute;
      const folder = request.toolName === "read" ? target.slice(0, Math.max(target.lastIndexOf("/"), 0)) : target;
      // Never the whole disk.
      if (folder === "" || /^(?:[A-Za-z]:)?\/?$/.test(folder) || /^\/\/[^/]+\/[^/]+\/?$/.test(folder)) break;
      matchers.push({ kind: "path", glob: `${escapeGlob(folder)}/**`, tools: READ_RULE_TOOLS });
      break;
    }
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
