// Finds the user's `pi` executable and checks its version (core.md 10.1).
//
// Order: the `piAtelier.pi.path` setting → PATH → known install locations → the login shell's PATH.
// Each candidate is run with `--version`; the first one that runs and is new enough wins.
//
// Windows (UNTESTED on Windows itself; the pure parsing below is unit-tested on any OS): npm installs `pi.cmd`
// and `pi.ps1` shims. Node refuses to spawn `.cmd` files without a shell, and a shell would re-interpret our
// arguments, so a shim is resolved to `node <cli script>` and spawned directly.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { PiBinaryInfo, PiLocateFailure } from "../ports";

// ---------------------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------------------

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated prerelease identifiers (`1.2.0-beta.1` → ["beta", "1"]). Empty for a release. */
  prerelease: string[];
  /** The text that was parsed, without a leading `v`. */
  text: string;
}

const VERSION_PATTERN = /(?:^|[^0-9A-Za-z.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?/;

/** Finds the first `x.y.z[-pre]` in `text` (for example `1.0.2`, `v1.7.0`, `pi 1.2.0-beta.1`). */
export function parseVersion(text: string): Version | undefined {
  const match = VERSION_PATTERN.exec(text);
  if (!match) return undefined;
  const [, major, minor, patch, pre] = match;
  const prerelease = pre ? pre.split(".") : [];
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease,
    text: `${major}.${minor}.${patch}${pre ? `-${pre}` : ""}`,
  };
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
  if (aNum) return -1; // numeric identifiers sort before alphanumeric ones
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semantic-version order: negative when `a < b`. A prerelease sorts before its release. */
export function compareVersions(a: Version, b: Version): number {
  const core = Math.sign(a.major - b.major) || Math.sign(a.minor - b.minor) || Math.sign(a.patch - b.patch);
  if (core !== 0) return core;
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const c = compareIdentifiers(x, y);
    if (c !== 0) return c;
  }
  return 0;
}

/** True when `version` (text) is at least `minimum`. Unparseable input is never "at least". */
export function isAtLeast(version: string, minimum: string): boolean {
  const v = parseVersion(version);
  const m = parseVersion(minimum);
  if (!v || !m) return false;
  return compareVersions(v, m) >= 0;
}

/**
 * Pi releases before this pin dependency versions with published security advisories (undici, cross-spawn); 1.8.0
 * pins fixed ones. Older Pi still works (the minimum stays the pinned devDependency), but users are told once.
 */
export const RECOMMENDED_PI_VERSION = "1.8.0";

/**
 * Whether to recommend updating a Pi of `version`: it is older than RECOMMENDED_PI_VERSION and the recommendation
 * was not shown for this version yet (`shownFor`).
 */
export function shouldRecommendPiUpdate(version: string, shownFor: string | undefined): boolean {
  if (parseVersion(version) === undefined || isAtLeast(version, RECOMMENDED_PI_VERSION)) return false;
  return shownFor !== version;
}

// ---------------------------------------------------------------------------------------------------------
// Windows shims (pure, unit-tested; UNTESTED on a real Windows machine)
// ---------------------------------------------------------------------------------------------------------

const SCRIPT_EXT = "(?:[cm]?js)";

/**
 * Extracts the CLI script from an npm / pnpm `.cmd` shim, e.g.
 * `"%dp0%\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js" %*`.
 */
export function parseCmdShim(content: string, shimDir: string): string | undefined {
  const pattern = new RegExp(`"(%~?dp0%?)([^"]*?\\.${SCRIPT_EXT})"`, "i");
  const match = pattern.exec(content);
  if (!match) return undefined;
  const relative = (match[2] ?? "").replace(/^[\\/]+/, "");
  return path.win32.normalize(path.win32.join(shimDir, relative));
}

/** Extracts the CLI script from an npm `.ps1` shim, e.g. `"$basedir/node_modules/…/cli.js"`. */
export function parsePs1Shim(content: string, shimDir: string): string | undefined {
  const pattern = new RegExp(`"\\$basedir([\\\\/][^"]*?\\.${SCRIPT_EXT})"`, "i");
  const match = pattern.exec(content);
  if (!match) return undefined;
  const relative = (match[1] ?? "").replace(/^[\\/]+/, "");
  return path.win32.normalize(path.win32.join(shimDir, relative));
}

// ---------------------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------------------

/** How to start Pi: `command` followed by `prefixArgs`, then Pi's own arguments. */
export interface PiCommand {
  command: string;
  prefixArgs: string[];
}

export type LocateResult =
  | { ok: true; binary: PiBinaryInfo; command: PiCommand }
  | { ok: false; failure: PiLocateFailure };

export interface LocatorEnvironment {
  platform: NodeJS.Platform;
  homedir: string;
  /** The extension host's environment (PATH, PATHEXT, APPDATA, …). */
  env: NodeJS.ProcessEnv;
  /** The login shell's environment, when it could be captured. Only awaited if the other steps found nothing. */
  loginShellEnv(): Promise<Record<string, string> | undefined>;
  /** Environment to run `--version` with, given the directory of the candidate (so `env node` resolves). */
  versionEnv(binaryDir: string): Promise<NodeJS.ProcessEnv>;
  versionTimeoutMs?: number;
  /** Replaces `knownDirectories()` (tests must not probe the machine's real install locations). */
  knownDirs?: () => Promise<string[]>;
}

function pathModule(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

function envValue(env: NodeJS.ProcessEnv | Record<string, string>, name: string, platform: NodeJS.Platform) {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * The folders of a PATH value that are absolute. A relative entry (`node_modules/.bin`, `.`) would look in the
 * extension host's working directory, which can be the repository: its own `pi` or `node` would run (security
 * audit 2026-12-03, B-10). On Windows only drive paths count (a share would be opened on the way, B-1).
 */
export function pathDirectories(value: string | undefined, platform: NodeJS.Platform): string[] {
  return splitPathList(value, platform).filter((dir) =>
    platform === "win32" ? /^[A-Za-z]:[\\/]/.test(dir) : dir.startsWith("/"),
  );
}

export function splitPathList(value: string | undefined, platform: NodeJS.Platform): string[] {
  if (!value) return [];
  const delimiter = platform === "win32" ? ";" : ":";
  return value
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0);
}

/** File names that `pi` may have in one directory, in preference order. */
export function executableNames(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "win32") return [name];
  const pathext = splitPathList(envValue(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD", platform).map((e) =>
    e.toLowerCase(),
  );
  const extensions = [...pathext.filter((e) => e === ".exe" || e === ".cmd" || e === ".bat" || e === ".com"), ".ps1"];
  return [...new Set(extensions)].map((ext) => `${name}${ext}`);
}

/** Install locations that are often missing from the PATH of a GUI-launched editor. */
export async function knownDirectories(
  platform: NodeJS.Platform,
  homedir: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const p = pathModule(platform);
  const home = (...parts: string[]) => p.join(homedir, ...parts);
  const fromEnv = (name: string, ...parts: string[]) => {
    const value = envValue(env, name, platform);
    return value ? [p.join(value, ...parts)] : [];
  };
  if (platform === "win32") {
    // UNTESTED on Windows.
    return [
      ...fromEnv("PI_CODING_AGENT_DIR", "bin"),
      home(".pi", "agent", "bin"),
      ...fromEnv("APPDATA", "npm"),
      ...fromEnv("NPM_CONFIG_PREFIX"),
      ...fromEnv("PNPM_HOME"),
      ...fromEnv("LOCALAPPDATA", "pnpm"),
      ...fromEnv("VOLTA_HOME", "bin"),
      ...fromEnv("LOCALAPPDATA", "Volta", "bin"),
      home(".bun", "bin"),
    ];
  }
  const dirs = [
    ...fromEnv("PI_CODING_AGENT_DIR", "bin"),
    home(".pi", "agent", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    home(".linuxbrew", "bin"),
    ...fromEnv("NPM_CONFIG_PREFIX", "bin"),
    ...fromEnv("npm_config_prefix", "bin"),
    home(".npm-global", "bin"),
    home(".npm-packages", "bin"),
    ...fromEnv("VOLTA_HOME", "bin"),
    home(".volta", "bin"),
    home(".bun", "bin"),
    ...fromEnv("PNPM_HOME"),
    platform === "darwin" ? home("Library", "pnpm") : home(".local", "share", "pnpm"),
    home(".local", "bin"),
    home(".asdf", "shims"),
    home(".local", "share", "mise", "shims"),
    ...fromEnv("NVM_BIN"),
  ];
  // nvm keeps one global bin per Node version; prefer the newest.
  try {
    const nvmRoot = home(".nvm", "versions", "node");
    const versions = (await fs.promises.readdir(nvmRoot))
      .map((name) => ({ name, version: parseVersion(name) }))
      .filter((entry): entry is { name: string; version: Version } => entry.version !== undefined)
      .sort((a, b) => compareVersions(b.version, a.version));
    for (const entry of versions) dirs.push(p.join(nvmRoot, entry.name, "bin"));
  } catch {
    // No nvm.
  }
  return dirs;
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    await fs.promises.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Searches `dirs` for `name` (with PATHEXT on Windows). */
async function findInDirs(
  name: string,
  dirs: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const p = pathModule(platform);
  for (const dir of dirs) {
    for (const file of executableNames(name, platform, env)) {
      const full = p.join(dir, file);
      if (await isExecutableFile(full, platform)) return full;
    }
  }
  return undefined;
}

/**
 * Node for running a `.js` CLI: next to the shim first, then the absolute PATH folders. Never the bare name: on
 * Windows that would find a `node.exe` in the working directory first (security audit B-10).
 */
async function findNode(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  besideDir: string,
): Promise<string | undefined> {
  const p = pathModule(platform);
  const beside = p.join(besideDir, platform === "win32" ? "node.exe" : "node");
  if (await isExecutableFile(beside, platform)) return beside;
  const dirs = pathDirectories(envValue(env, "PATH", platform), platform);
  if (platform === "win32") {
    for (const dir of dirs) {
      const candidate = p.join(dir, "node.exe");
      if (await fileExists(candidate)) return candidate;
    }
    return undefined;
  }
  return findInDirs("node", dirs, platform, env);
}

const NODE_MISSING = "Node.js was not found next to the Pi CLI or in an absolute PATH folder";

/** Turns a found file into something `spawn` can start without a shell. */
export async function resolveCommand(
  file: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; command: PiCommand; scriptPath: string } | { ok: false; detail: string }> {
  const p = pathModule(platform);
  const ext = p.extname(file).toLowerCase();
  const dir = p.dirname(file);
  const isScript = ext === ".js" || ext === ".mjs" || ext === ".cjs";

  if (platform !== "win32") {
    if (await isExecutableFile(file, platform))
      return { ok: true, command: { command: file, prefixArgs: [] }, scriptPath: file };
    if (isScript && (await fileExists(file))) {
      const node = await findNode(platform, env, dir);
      if (node === undefined) return { ok: false, detail: NODE_MISSING };
      return { ok: true, command: { command: node, prefixArgs: [file] }, scriptPath: file };
    }
    return { ok: false, detail: (await fileExists(file)) ? "the file is not executable" : "the file does not exist" };
  }

  // Windows (UNTESTED on Windows).
  if (!(await fileExists(file))) return { ok: false, detail: "the file does not exist" };
  if (ext === ".exe" || ext === ".com")
    return { ok: true, command: { command: file, prefixArgs: [] }, scriptPath: file };
  let script: string | undefined;
  if (isScript) script = file;
  else if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") {
    let content: string;
    try {
      content = await fs.promises.readFile(file, "utf8");
    } catch (error) {
      return { ok: false, detail: `cannot read the shim: ${String(error)}` };
    }
    script = ext === ".ps1" ? parsePs1Shim(content, dir) : parseCmdShim(content, dir);
    if (!script) {
      return {
        ok: false,
        detail: `cannot find the Pi CLI script inside the ${ext} shim; set the path to Pi's cli.js or to pi.exe instead`,
      };
    }
    if (!(await fileExists(script))) return { ok: false, detail: `the shim points to a missing script: ${script}` };
  } else {
    return { ok: false, detail: "on Windows the path must name a .exe, .cmd, .ps1 or .js file" };
  }
  const node = await findNode(platform, env, dir);
  if (node === undefined) return { ok: false, detail: NODE_MISSING };
  return { ok: true, command: { command: node, prefixArgs: [script] }, scriptPath: script };
}

export interface VersionProbe {
  ok: boolean;
  /** Parsed version text when ok. */
  version?: string;
  detail?: string;
}

/** Runs `<command> --version` without a shell and parses the output. Never rejects. */
export function probeVersion(command: PiCommand, env: NodeJS.ProcessEnv, timeoutMs = 15_000): Promise<VersionProbe> {
  return new Promise<VersionProbe>((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (result: VersionProbe) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.command, [...command.prefixArgs, "--version"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      done({ ok: false, detail: error instanceof Error ? error.message : String(error) });
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      done({ ok: false, detail: `\`--version\` did not finish within ${timeoutMs} ms` });
    }, timeoutMs);
    const cap = 64 * 1024;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < cap) out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.length < cap) err += chunk.toString("utf8");
    });
    child.on("error", (error) => done({ ok: false, detail: error.message }));
    child.on("close", (code, signal) => {
      if (code !== 0) {
        const tail = err.trim().split("\n").slice(-5).join("\n");
        done({ ok: false, detail: `\`--version\` exited with ${signal ?? `code ${code}`}${tail ? `: ${tail}` : ""}` });
        return;
      }
      const version = parseVersion(out) ?? parseVersion(err);
      if (!version) {
        done({ ok: false, detail: `unexpected \`--version\` output: ${out.trim().slice(0, 200) || "(empty)"}` });
        return;
      }
      done({ ok: true, version: version.text });
    });
  });
}

function expandHome(value: string, homedir: string, platform: NodeJS.Platform): string {
  if (value === "~") return homedir;
  if (value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"))) {
    return pathModule(platform).join(homedir, value.slice(2));
  }
  return value;
}

type CandidateOutcome =
  | { kind: "ok"; result: Extract<LocateResult, { ok: true }> }
  | { kind: "tooOld"; failure: PiLocateFailure }
  | { kind: "notExecutable"; failure: PiLocateFailure };

async function checkCandidate(
  file: string,
  source: PiBinaryInfo["source"],
  minimumVersion: string,
  locator: LocatorEnvironment,
): Promise<CandidateOutcome> {
  const { platform } = locator;
  const env = await locator.versionEnv(pathModule(platform).dirname(file));
  const resolved = await resolveCommand(file, platform, env);
  if (!resolved.ok)
    return { kind: "notExecutable", failure: { reason: "notExecutable", path: file, detail: resolved.detail } };
  const probe = await probeVersion(resolved.command, env, locator.versionTimeoutMs);
  if (!probe.ok || !probe.version) {
    return {
      kind: "notExecutable",
      failure: { reason: "notExecutable", path: file, detail: probe.detail ?? "unknown" },
    };
  }
  const binary: PiBinaryInfo = {
    path: platform === "win32" ? resolved.scriptPath : file,
    version: probe.version,
    source,
  };
  if (!isAtLeast(probe.version, minimumVersion)) {
    return { kind: "tooOld", failure: { reason: "tooOld", found: binary, minimum: minimumVersion } };
  }
  return { kind: "ok", result: { ok: true, binary, command: resolved.command } };
}

/**
 * Finds Pi. `settingPath` (the `piAtelier.pi.path` setting) wins when set: it is then the only candidate,
 * so a mistake in it is reported instead of silently using another Pi.
 */
export async function locatePi(
  settingPath: string,
  minimumVersion: string,
  locator: LocatorEnvironment,
): Promise<LocateResult> {
  const { platform, env, homedir } = locator;
  const p = pathModule(platform);
  const explicit = settingPath.trim();

  if (explicit) {
    const expanded = expandHome(explicit, homedir, platform);
    let file: string | undefined;
    if (p.isAbsolute(expanded)) file = expanded;
    else if (!expanded.includes("/") && !expanded.includes("\\")) {
      // A bare command name: look it up like a shell would.
      const shellEnv = await locator.loginShellEnv();
      const dirs = [
        ...pathDirectories(envValue(env, "PATH", platform), platform),
        ...pathDirectories(shellEnv ? envValue(shellEnv, "PATH", platform) : undefined, platform),
      ];
      file = await findInDirs(expanded, dirs, platform, env);
      if (!file)
        return { ok: false, failure: { reason: "notExecutable", path: expanded, detail: "not found on PATH" } };
    } else {
      return { ok: false, failure: { reason: "notExecutable", path: expanded, detail: "the path must be absolute" } };
    }
    const outcome = await checkCandidate(file, "setting", minimumVersion, locator);
    return outcome.kind === "ok" ? outcome.result : { ok: false, failure: outcome.failure };
  }

  const searched: string[] = [];
  const seen = new Set<string>();
  let tooOld: PiLocateFailure | undefined;
  let notExecutable: PiLocateFailure | undefined;

  const tryDirs = async (dirs: readonly string[], source: PiBinaryInfo["source"]) => {
    for (const dir of dirs) {
      if (searched.includes(dir)) continue;
      searched.push(dir);
      for (const name of executableNames("pi", platform, env)) {
        const file = p.join(dir, name);
        if (!(await isExecutableFile(file, platform))) continue;
        let key = file;
        try {
          key = await fs.promises.realpath(file);
        } catch {
          // Keep the unresolved path.
        }
        if (seen.has(key)) continue;
        seen.add(key);
        const outcome = await checkCandidate(file, source, minimumVersion, locator);
        if (outcome.kind === "ok") return outcome.result;
        if (outcome.kind === "tooOld") tooOld ??= outcome.failure;
        else notExecutable ??= outcome.failure;
        // One usable file per directory is enough: a .cmd beside a .ps1 is the same install.
        break;
      }
    }
    return undefined;
  };

  const fromPath = await tryDirs(pathDirectories(envValue(env, "PATH", platform), platform), "path");
  if (fromPath) return fromPath;
  const known = locator.knownDirs ? await locator.knownDirs() : await knownDirectories(platform, homedir, env);
  const fromKnown = await tryDirs(known, "knownLocation");
  if (fromKnown) return fromKnown;
  const shellEnv = await locator.loginShellEnv();
  const fromShell = await tryDirs(
    pathDirectories(shellEnv ? envValue(shellEnv, "PATH", platform) : undefined, platform),
    "loginShell",
  );
  if (fromShell) return fromShell;

  const failure: PiLocateFailure = tooOld ?? notExecutable ?? { reason: "notFound", searched };
  return { ok: false, failure };
}

/** A one-line English description of a locate failure (for logs and error messages). */
export function describeLocateFailure(failure: PiLocateFailure): string {
  switch (failure.reason) {
    case "notFound":
      return `Pi was not found (searched ${failure.searched.length} locations)`;
    case "tooOld":
      return `Pi ${failure.found.version} at ${failure.found.path} is older than the minimum supported version ${failure.minimum}`;
    case "notExecutable":
      return `Cannot run Pi at ${failure.path}: ${failure.detail}`;
  }
}
