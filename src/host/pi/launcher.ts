// `PiLauncher`: locate Pi, build its command line and environment, start it, and hand back a connection once
// it answers `get_state` (core.md 3.3, 10).

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type CreatePiLauncher,
  type Logger,
  PiCommandError,
  type PiConnection,
  PiLaunchError,
  type PiLauncher,
  type PiLaunchOptions,
  type PiSettings,
  PiTimeoutError,
} from "../ports";
import { describeLocateFailure, type LocateResult, locatePi } from "./locator";
import { RpcConnection } from "./rpcClient";
import { captureLoginShellEnv, createShellEnvCache, type EnvRecord, SHELL_ENV_TIMEOUT_MS } from "./shellEnv";
import { createTransport, type ProcessHandle, type ShutdownTimings, spawnPiProcess } from "./transport";

// Errors live in ../ports so that sessions can recognize them without importing this module.
export { isNoModelMessage, PiLaunchError, type PiLaunchFailureReason } from "../ports";

// ---------------------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------------------

/** Flags the launcher owns. In user-supplied extra arguments they are dropped (with a warning). */
const RESERVED_WITH_VALUE = new Set(["--mode", "--session", "--session-id", "--fork", "--export"]);
const RESERVED_FLAGS = new Set([
  "--no-session",
  "-p",
  "--print",
  "-c",
  "--continue",
  "-r",
  "--resume",
  "-h",
  "--help",
  "-v",
  "--version",
  // Project trust follows VS Code's Workspace Trust; settings must not be able to override it.
  "-a",
  "--approve",
  "-na",
  "--no-approve",
]);

/**
 * Removes arguments that would break RPC mode, choose a different session, or override project trust.
 * Everything after a literal `--` is passed through untouched.
 */
export function filterExtraArgs(args: readonly string[], onDropped?: (arg: string, reason: string) => void): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") {
      out.push(...args.slice(i));
      break;
    }
    const name = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (RESERVED_WITH_VALUE.has(name)) {
      onDropped?.(arg, "is set by Pi Atelier");
      if (name === arg) i++; // also skip its value
      continue;
    }
    if (RESERVED_FLAGS.has(name)) {
      onDropped?.(arg, "is set by Pi Atelier");
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * `pi --mode rpc [--session <file> | --no-session] [--approve | --no-approve] (-e <ext>)… <extra args>`.
 * Extra arguments are the settings' `extraArgs` followed by the launch's own `extraArgs`.
 */
export function buildPiArgs(
  options: PiLaunchOptions,
  settingsExtraArgs: readonly string[] = [],
  onDropped?: (arg: string, reason: string) => void,
): string[] {
  const args = ["--mode", "rpc"];
  if (options.sessionFile) args.push("--session", options.sessionFile);
  else if (options.noSession) args.push("--no-session");
  if (options.trust === "approve") args.push("--approve");
  else if (options.trust === "noApprove") args.push("--no-approve");
  for (const extension of options.extensions) args.push("-e", extension);
  args.push(...filterExtraArgs([...settingsExtraArgs, ...(options.extraArgs ?? [])], onDropped));
  return args;
}

/** The argument list for logs: values of options that may carry secrets are masked. */
/** Options whose value is a credential: `--api-key`, `--token`, `--auth-token`, `--secret`, `--password`, … */
const SECRET_OPTION = /^--?[\w-]*(key|token|secret|password|passwd|credential)[\w-]*$/i;

/** Arguments as logged: the value of any option that names a credential is hidden (security audit B-13). */
export function redactArgs(args: readonly string[]): string[] {
  return args.map((arg, i) => {
    const eq = arg.indexOf("=");
    if (arg.startsWith("-") && eq > 0 && SECRET_OPTION.test(arg.slice(0, eq))) return `${arg.slice(0, eq)}=***`;
    const previous = args[i - 1];
    return previous !== undefined && SECRET_OPTION.test(previous) && !arg.startsWith("-") ? "***" : arg;
  });
}

/** Text for the log with credentials hidden (security audit B-13). Lives in src/host/logText.ts. */
export { redactSecrets } from "../logText";

// ---------------------------------------------------------------------------------------------------------
// Extension paths
// ---------------------------------------------------------------------------------------------------------

/**
 * Unicode spaces that Pi replaces with an ASCII space in an `-e` path before loading it (Pi 1.0.2,
 * `normalizePath(…, { normalizeUnicodeSpaces })` in dist/utils/paths.js). A path with one of them names a file that
 * does not exist, and Pi cannot start: for example a Windows user name with a full-width space.
 */
const PI_REWRITTEN_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;

export function hasPiRewrittenSpace(text: string): boolean {
  return PI_REWRITTEN_SPACES.test(text);
}

/** Pi cannot load a bundled extension from where VS Code keeps it (`hasPiRewrittenSpace`, no short form). */
export class ExtensionPathError extends PiLaunchError {
  constructor(readonly extensionDir: string) {
    super(
      "spawn",
      `Pi cannot load Pi Atelier's extensions from ${extensionDir}: the path has a non-ASCII space (for example a ` +
        "full-width space in the user name), and Pi changes it to an ASCII space before loading the file. Start VS " +
        "Code with --user-data-dir set to a folder whose path has no such space.",
    );
    this.name = "ExtensionPathError";
  }
}

/**
 * The `-e` arguments for the bundled extensions. Pi turns Unicode spaces into ASCII spaces in an extension's path,
 * after resolving it to an absolute path, so neither `~/…` nor a relative path avoids them (checked with Pi 1.0.2).
 * On Windows the 8.3 short form of the path (`C:\Users\YAMADA~1\…`) has none, when the volume keeps short names;
 * `shortPath` returns it, checked to be the same file. Otherwise this throws ExtensionPathError, which the chat shows.
 */
export async function piExtensionArguments(
  files: readonly string[],
  options: { platform: NodeJS.Platform; shortPath?: ((file: string) => Promise<string | undefined>) | undefined },
): Promise<string[]> {
  const out: string[] = [];
  for (const file of files) {
    if (!hasPiRewrittenSpace(file)) {
      out.push(file);
      continue;
    }
    const short = options.platform === "win32" ? await options.shortPath?.(file).catch(() => undefined) : undefined;
    if (short === undefined || hasPiRewrittenSpace(short)) {
      throw new ExtensionPathError(options.platform === "win32" ? path.win32.dirname(file) : path.posix.dirname(file));
    }
    out.push(short);
  }
  return out;
}

/**
 * The 8.3 short form of an existing Windows path (`for %I in (…) do echo %~sI`), only when it names the same file.
 * Undefined when the volume has no short names or anything fails.
 */
export async function windowsShortPath(file: string): Promise<string | undefined> {
  if (/["%^&|<>\r\n]/.test(file)) return undefined;
  const shell = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  const output = await new Promise<string | undefined>((resolve) => {
    execFile(
      shell,
      ["/d", "/s", "/c", `"for %I in ("${file}") do @echo %~sI"`],
      { windowsVerbatimArguments: true, windowsHide: true, timeout: 5_000, encoding: "utf8" },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
  const short = output?.trim().split(/\r?\n/)[0];
  if (!short || !/^[A-Za-z]:\\/.test(short) || short === file) return undefined;
  try {
    const [a, b] = await Promise.all([fs.promises.stat(short), fs.promises.stat(file)]);
    return a.dev === b.dev && a.ino === b.ino && a.isFile() ? short : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------------------

/**
 * Variables that belong to the VS Code / Electron process and must not leak into Pi and the tools it runs
 * (the same rules VS Code applies to its integrated terminal). `ELECTRON_RUN_AS_NODE` in particular would
 * turn any Electron app that a tool starts into plain Node.
 */
const HOST_ONLY_VARIABLES = [
  /^ELECTRON_.+$/,
  /^VSCODE_(?!(?:PORTABLE|SHELL_LOGIN|ENV_REPLACE|ENV_APPEND|ENV_PREPEND)$).+$/,
  /^SNAP(?:|_.*)$/,
  /^GDK_PIXBUF_.+$/,
];

function isHostOnly(key: string): boolean {
  return HOST_ONLY_VARIABLES.some((pattern) => pattern.test(key));
}

export interface EnvironmentLayers {
  platform: NodeJS.Platform;
  /** The extension host's environment. */
  processEnv: NodeJS.ProcessEnv;
  /** The login shell's environment (overrides the process environment). */
  shellEnv?: EnvRecord;
  /** `piAtelier.pi.env`. */
  settingsEnv?: Record<string, string>;
  /** `PiLaunchOptions.env` (bridge token, web tool keys). Wins over everything. */
  launchEnv?: Record<string, string>;
  /** Directories appended to PATH when absent (the directory of the pi binary, so `#!/usr/bin/env node` works). */
  appendPath?: readonly string[];
}

function setVar(env: Record<string, string>, key: string, value: string, caseInsensitive: boolean): void {
  if (caseInsensitive) {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing !== key && existing.toUpperCase() === upper) delete env[existing];
    }
  }
  env[key] = value;
}

function getVarKey(env: Record<string, string>, key: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return key in env ? key : undefined;
  return Object.keys(env).find((k) => k.toUpperCase() === key.toUpperCase());
}

/**
 * Whether a PATH entry names one folder whatever the working directory is. Pi runs in the repository, so an empty or
 * relative entry (`.`, `node_modules/.bin`) would let the repository's own `node`, `ls` or `git` run instead of the
 * user's, in every mode (security audit 2026-12-08, S-3). Windows: a drive path or a share (`\\server\share`), quotes
 * allowed; `C:foo` and `\foo` depend on the current drive or folder.
 */
function isAbsolutePathEntry(entry: string, windows: boolean): boolean {
  if (!windows) return entry.startsWith("/");
  const bare = entry.trim().replace(/^"(.*)"$/, "$1");
  return /^[A-Za-z]:[\\/]/.test(bare) || /^[\\/]{2}[^\\/]/.test(bare);
}

/**
 * The PATH Pi gets: absolute entries only, in their order. `~` and `~/…` become the home folder (bash expands them in
 * PATH; `env` and `spawn` would look for a folder named `~` in the repository). Then `append`, for each folder not yet
 * there. Undefined when nothing is left: an empty PATH means "the current folder" to `execvp`.
 */
export function cleanPathValue(
  value: string | undefined,
  options: { platform: NodeJS.Platform; home?: string | undefined; append?: readonly string[] },
): string | undefined {
  const windows = options.platform === "win32";
  const delimiter = windows ? ";" : ":";
  const home = options.home?.startsWith("/") ? options.home.replace(/\/+$/, "") : undefined;
  const entries: string[] = [];
  for (const raw of (value ?? "").split(delimiter)) {
    let entry = raw;
    if (!windows && (entry === "~" || entry.startsWith("~/"))) {
      if (!home) continue;
      entry = home + entry.slice(1);
    }
    if (entry.length > 0 && isAbsolutePathEntry(entry, windows)) entries.push(entry);
  }
  const normalize = (dir: string) => (windows ? dir.toLowerCase().replace(/[\\/]+$/, "") : dir.replace(/\/+$/, ""));
  const present = new Set(entries.map(normalize));
  for (const dir of options.append ?? []) {
    if (dir && isAbsolutePathEntry(dir, windows) && !present.has(normalize(dir))) {
      entries.push(dir);
      present.add(normalize(dir));
    }
  }
  return entries.length > 0 ? entries.join(delimiter) : undefined;
}

/**
 * process env ← login-shell env ← settings env ← launch env (later layers win). Windows keys are case-insensitive.
 * PATH keeps only absolute folders (`cleanPathValue`), then gets `appendPath`.
 */
export function mergeEnvironment(layers: EnvironmentLayers): Record<string, string> {
  const ci = layers.platform === "win32";
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(layers.processEnv)) {
    if (value !== undefined && !isHostOnly(key)) setVar(env, key, value, ci);
  }
  for (const [key, value] of Object.entries(layers.shellEnv ?? {})) {
    if (!isHostOnly(key)) setVar(env, key, value, ci);
  }
  for (const [key, value] of Object.entries(layers.settingsEnv ?? {})) setVar(env, key, value, ci);
  for (const [key, value] of Object.entries(layers.launchEnv ?? {})) setVar(env, key, value, ci);
  const pathKey = getVarKey(env, "PATH", ci);
  if (pathKey !== undefined || (layers.appendPath?.length ?? 0) > 0) {
    const cleaned = cleanPathValue(pathKey === undefined ? undefined : env[pathKey], {
      platform: layers.platform,
      home: ci ? undefined : env.HOME,
      append: layers.appendPath ?? [],
    });
    if (pathKey !== undefined) delete env[pathKey];
    if (cleaned !== undefined) env[pathKey ?? "PATH"] = cleaned;
  }
  return env;
}

/**
 * git settings forced on every git command the chat's Pi runs, through `GIT_CONFIG_COUNT/KEY_n/VALUE_n` (command
 * scope: above the repository's own config, and a "protected" scope that `safe.bareRepository` honours). Security
 * audit A-3: a folder shaped like a bare repository (`HEAD`, `config`, `objects/`, `refs/`) would otherwise be used
 * with its own config, and a repository config's `core.fsmonitor` runs on `git status` / `git diff`.
 *
 * `diff.external` is not overridden: git has no value for "none", and an empty one makes every `git diff` fail
 * ("cannot run"). It and other config-defined programs are reached only through a config file, which the approval
 * policy protects (`.git/**`) and `safe.bareRepository=explicit` keeps fake repositories from supplying.
 */
export const GIT_HARDENING: readonly (readonly [key: string, value: string])[] = [
  ["safe.bareRepository", "explicit"],
  ["core.fsmonitor", "false"],
];

/**
 * Appends `GIT_HARDENING` after any `GIT_CONFIG_COUNT` entries the user already has (later entries win). A count git
 * could not read would make every git command fail, so it is replaced and the entries start over at 0.
 */
export function hardenGitEnvironment(env: Record<string, string>, platform: NodeJS.Platform): Record<string, string> {
  const ci = platform === "win32";
  const out = { ...env };
  const countKey = getVarKey(out, "GIT_CONFIG_COUNT", ci) ?? "GIT_CONFIG_COUNT";
  const current = out[countKey];
  const base = current !== undefined && /^\d{1,4}$/.test(current) ? Number(current) : 0;
  GIT_HARDENING.forEach(([key, value], index) => {
    setVar(out, `GIT_CONFIG_KEY_${base + index}`, key, ci);
    setVar(out, `GIT_CONFIG_VALUE_${base + index}`, value, ci);
  });
  setVar(out, countKey, String(base + GIT_HARDENING.length), ci);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Launcher
// ---------------------------------------------------------------------------------------------------------

/** Test seams and tunables. Production uses the defaults. */
export interface LauncherInternals {
  platform: NodeJS.Platform;
  homedir: string;
  processEnv: NodeJS.ProcessEnv;
  /** Captures the login-shell environment; resolve `undefined` when unavailable. */
  loadShellEnv: (logger: Logger) => Promise<EnvRecord | undefined>;
  /** Spawns the process (replace with a relay or an in-process fake). */
  spawn: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ProcessHandle;
  startupTimeoutMs: number;
  versionTimeoutMs: number;
  shutdown: ShutdownTimings;
  maxRecordBytes?: number;
  /** Replaces the built-in list of known install directories. */
  knownDirs?: () => Promise<string[]>;
  /** The 8.3 short form of a Windows path (`windowsShortPath`); for extension paths Pi would rewrite. */
  shortPath?: (file: string) => Promise<string | undefined>;
}

export type LauncherDeps = Parameters<CreatePiLauncher>[0];

export function defaultLauncherInternals(): LauncherInternals {
  const platform = process.platform;
  return {
    platform,
    homedir: os.homedir(),
    processEnv: process.env,
    loadShellEnv: (logger) =>
      captureLoginShellEnv({ platform, env: process.env, timeoutMs: SHELL_ENV_TIMEOUT_MS, logger }),
    spawn: (command, args, options) => spawnPiProcess(command, args, { ...options, platform }),
    ...(platform === "win32" ? { shortPath: windowsShortPath } : {}),
    startupTimeoutMs: 30_000,
    versionTimeoutMs: 15_000,
    shutdown: {},
  };
}

class Launcher implements PiLauncher {
  private readonly shellEnv;
  private located: Promise<LocateResult> | undefined;
  private generation = 0;

  constructor(
    private readonly deps: LauncherDeps,
    private readonly internals: LauncherInternals,
  ) {
    this.shellEnv = createShellEnvCache(() => internals.loadShellEnv(deps.logger));
  }

  async locate(): ReturnType<PiLauncher["locate"]> {
    const result = await this.resolve();
    return result.ok ? { ok: true, binary: result.binary } : { ok: false, failure: result.failure };
  }

  async cliEnvironment(): ReturnType<PiLauncher["cliEnvironment"]> {
    const located = await this.resolve();
    if (!located.ok) return undefined;
    const settings = this.settings();
    const env = mergeEnvironment({
      platform: this.internals.platform,
      processEnv: this.internals.processEnv,
      shellEnv: await this.shellEnv.get(),
      settingsEnv: settings.env,
      appendPath: this.shebangPath(located.binary.path),
    });
    return { command: located.command.command, prefixArgs: [...located.command.prefixArgs], env };
  }

  /**
   * The environment Pi gets (process ← login shell ← `piAtelier.pi.env`), also while no Pi binary is found. Everything
   * that resolves Pi's agent directory or session folder uses it, so they all name the folders sessions use.
   */
  async environment(): Promise<Record<string, string>> {
    return mergeEnvironment({
      platform: this.internals.platform,
      processEnv: this.internals.processEnv,
      shellEnv: await this.shellEnv.get(),
      settingsEnv: this.settings().env,
    });
  }

  invalidate(): void {
    this.generation++;
    this.located = undefined;
    this.shellEnv.invalidate();
  }

  async launch(options: PiLaunchOptions): Promise<PiConnection> {
    const logger = options.logger ?? this.deps.logger;
    if (options.sessionFile && options.noSession) {
      throw new PiLaunchError("invalidOptions", "sessionFile and noSession cannot be combined");
    }

    const located = await this.resolve();
    if (!located.ok) {
      throw new PiLaunchError("locate", describeLocateFailure(located.failure), { locateFailure: located.failure });
    }

    const settings = this.settings();
    // The chat's Pi runs the model's shell commands: its git gets the hardening last, over every layer.
    const env = hardenGitEnvironment(
      mergeEnvironment({
        platform: this.internals.platform,
        processEnv: this.internals.processEnv,
        shellEnv: await this.shellEnv.get(),
        settingsEnv: settings.env,
        launchEnv: options.env,
        appendPath: this.shebangPath(located.binary.path),
      }),
      this.internals.platform,
    );
    // Pi rewrites Unicode spaces in `-e` paths (audit 2026-12-08, M5): use a form without them, or say why not.
    const extensions = await piExtensionArguments(options.extensions, {
      platform: this.internals.platform,
      shortPath: this.internals.shortPath,
    });
    extensions.forEach((arg, i) => {
      const original = options.extensions[i];
      if (arg !== original) logger.info(`Passing ${original} to Pi as ${arg}: its path has a non-ASCII space`);
    });
    const args = buildPiArgs({ ...options, extensions }, settings.extraArgs, (arg, why) =>
      logger.warn(`Ignoring the Pi argument "${arg}": it ${why}`),
    );
    const fullArgs = [...located.command.prefixArgs, ...args];
    logger.info(
      `Starting Pi ${located.binary.version}: ${located.command.command} ${redactArgs(fullArgs).join(" ")} (cwd ${options.cwd})`,
    );

    let handle: ProcessHandle;
    try {
      handle = this.internals.spawn(located.command.command, fullArgs, { cwd: options.cwd, env });
    } catch (error) {
      this.invalidate();
      throw new PiLaunchError("spawn", `Could not start Pi: ${String(error)}`, { cause: error });
    }
    const transport = createTransport(handle, { maxRecordBytes: this.internals.maxRecordBytes });
    const connection = new RpcConnection(transport, { logger, shutdown: this.internals.shutdown });

    try {
      await connection.request("get_state", {}, { timeoutMs: this.internals.startupTimeoutMs });
    } catch (error) {
      throw await this.startupFailure(connection, error);
    }
    logger.info(`Pi is running (pid ${connection.pid ?? "?"})`);
    return connection;
  }

  private async startupFailure(connection: RpcConnection, error: unknown): Promise<PiLaunchError> {
    const exit = connection.exitInfo;
    if (exit) {
      if (exit.code === null && exit.signal === null) {
        // The process never ran: the binary may have moved since it was located.
        this.invalidate();
        const osError = connection.exitError;
        return new PiLaunchError("spawn", `Could not start Pi${osError ? `: ${osError.message}` : ""}`, {
          stderrTail: exit.stderrTail,
          cause: osError ?? error,
        });
      }
      const how = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
      return new PiLaunchError("exited", `Pi exited during startup (${how})`, {
        exitCode: exit.code,
        signal: exit.signal,
        stderrTail: exit.stderrTail,
      });
    }
    const stderrTail = connection.stderrTail();
    await connection.dispose();
    if (error instanceof PiTimeoutError) {
      return new PiLaunchError("timeout", `Pi did not answer within ${error.timeoutMs} ms of starting`, {
        stderrTail,
      });
    }
    if (error instanceof PiCommandError) {
      return new PiLaunchError("protocol", `Pi rejected "get_state": ${error.message}`, { stderrTail, cause: error });
    }
    return new PiLaunchError("protocol", `Pi failed to start: ${String(error)}`, { stderrTail, cause: error });
  }

  private settings(): PiSettings {
    const settings = this.deps.getSettings();
    return { path: settings.path ?? "", extraArgs: settings.extraArgs ?? [], env: settings.env ?? {} };
  }

  /**
   * The binary's directory, to append to PATH: an npm-installed `pi` starts with `#!/usr/bin/env node`, and
   * `node` usually sits next to it even when the editor's PATH lacks that directory. Not needed on Windows,
   * where `node` is resolved explicitly (locator.ts).
   */
  private shebangPath(binaryPath: string): string[] {
    return this.internals.platform === "win32" ? [] : [path.posix.dirname(binaryPath)];
  }

  /** Cached locate; a failure is not cached, so installing Pi later needs no settings change. */
  private resolve(): Promise<LocateResult> {
    if (this.located) return this.located;
    const generation = this.generation;
    const settings = this.settings();
    const { platform, homedir, processEnv, versionTimeoutMs, knownDirs } = this.internals;
    const promise = locatePi(settings.path, this.deps.minimumVersion, {
      platform,
      homedir,
      env: processEnv,
      versionTimeoutMs,
      knownDirs,
      loginShellEnv: () => this.shellEnv.get(),
      versionEnv: async (binaryDir) =>
        mergeEnvironment({
          platform,
          processEnv,
          shellEnv: await this.shellEnv.get(),
          settingsEnv: settings.env,
          appendPath: platform === "win32" ? [] : [binaryDir],
        }),
    }).then((result) => {
      if (result.ok) {
        this.deps.logger.info(`Found Pi ${result.binary.version} at ${result.binary.path} (${result.binary.source})`);
      } else {
        this.deps.logger.warn(describeLocateFailure(result.failure));
        if (this.generation === generation && this.located === promise) this.located = undefined;
      }
      return result;
    });
    this.located = promise;
    return promise;
  }
}

/** A launcher that also tells the environment Pi gets (`environment()`), for the extension's own services. */
export type HostPiLauncher = PiLauncher & { environment(): Promise<Record<string, string>> };

/** Builds a launcher with explicit internals (tests, relays). */
export function createPiLauncherWith(deps: LauncherDeps, internals: Partial<LauncherInternals> = {}): HostPiLauncher {
  return new Launcher(deps, { ...defaultLauncherInternals(), ...internals });
}

export const createPiLauncher = ((deps: LauncherDeps): HostPiLauncher =>
  createPiLauncherWith(deps)) satisfies CreatePiLauncher;
