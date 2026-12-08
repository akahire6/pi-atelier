// Runs the REAL Pi binary (the pinned devDependency, or the one named by PIA_TEST_PI_BIN) in a sandbox for
// end-to-end tests: a temp agent dir, a temp workspace and a temp HOME, with the model provider pointed at the
// mock OpenAI server. Nothing here can read or write the developer's real ~/.pi/agent. See README.md.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readLines, toJsonLine } from "./lines";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const PINNED_PI_PACKAGE_DIR = path.join(REPO_ROOT, "node_modules", PI_PACKAGE_NAME);

/**
 * Runs the tests against another Pi: the path of that version's `pi` executable, for example
 * `.cache/pi-1.7.0/node_modules/.bin/pi` (what `npm run test:pi-compat` installs). A relative path is resolved
 * against the current directory. Unset: the pinned devDependency (`node_modules/.bin/pi`).
 */
/** The extension's version, which the built bridge reports as its own. */
export const EXTENSION_VERSION: string = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
).version;

export const TEST_PI_BIN_ENV = "PIA_TEST_PI_BIN";

function testPiBinOverride(): string | undefined {
  const value = process.env[TEST_PI_BIN_ENV]?.trim();
  return value ? path.resolve(value) : undefined;
}

/**
 * The `pi` executable under test, for code that spawns Pi by itself (the host launcher's `piAtelier.pi.path`):
 * `PIA_TEST_PI_BIN`, or the pinned `node_modules/.bin/pi`.
 */
export function piBinPath(): string {
  return (
    testPiBinOverride() ?? path.join(REPO_ROOT, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi")
  );
}

/** The npm package directory of the Pi under test; undefined when PIA_TEST_PI_BIN is not part of one. */
function piPackageDir(): string | undefined {
  const bin = testPiBinOverride();
  if (!bin) return PINNED_PI_PACKAGE_DIR;
  const candidates: string[] = [];
  // `<prefix>/node_modules/.bin/pi` (a symlink on POSIX, a shim on Windows) next to the package...
  candidates.push(path.join(path.dirname(bin), "..", PI_PACKAGE_NAME));
  // ...or the CLI file itself, somewhere inside the package.
  for (let dir = path.dirname(realpathOrSelf(bin)); ; dir = path.dirname(dir)) {
    candidates.push(dir);
    if (path.dirname(dir) === dir) break;
  }
  for (const dir of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: string };
      if (pkg.name === PI_PACKAGE_NAME) return realpathOrSelf(dir);
    } catch {
      // not a package root
    }
  }
  return undefined;
}

function readPiPackageJson(dir: string): { version: string; bin?: Record<string, string> | string } {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
    version: string;
    bin?: Record<string, string> | string;
  };
}

/**
 * Absolute path of the Pi CLI under test. For an npm install this is the JavaScript entry (run it with
 * `process.execPath`, or use `piCommand()`); for a standalone binary it is the binary itself.
 */
export function piCliPath(): string {
  const dir = piPackageDir();
  if (!dir) return realpathOrSelf(piBinPath());
  const pkg = readPiPackageJson(dir);
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
  if (!bin) throw new Error(`pi-harness: cannot find the \`pi\` bin entry of ${PI_PACKAGE_NAME} in ${dir}`);
  return path.join(dir, bin);
}

/** How to run the Pi CLI under test: `command` followed by `prefixArgs`, then Pi's own arguments. */
export function piCommand(): { command: string; prefixArgs: string[] } {
  const cli = piCliPath();
  return /\.[cm]?js$/i.test(cli) ? { command: process.execPath, prefixArgs: [cli] } : { command: cli, prefixArgs: [] };
}

let cachedVersion: { key: string; version: string } | undefined;

/** Version of the Pi under test (the pinned devDependency unless PIA_TEST_PI_BIN names another). */
export function piVersion(): string {
  const key = piBinPath();
  if (cachedVersion?.key === key) return cachedVersion.version;
  const dir = piPackageDir();
  let version: string;
  if (dir) {
    version = readPiPackageJson(dir).version;
  } else {
    // A standalone binary: ask it, inside a throwaway sandbox (even `--version` must not see the real ~/.pi).
    const { command, prefixArgs } = piCommand();
    const sandbox = createPiSandbox();
    let out: string;
    try {
      out = execFileSync(command, [...prefixArgs, "--version"], {
        encoding: "utf8",
        timeout: 30_000,
        cwd: sandbox.cwd,
        env: sandbox.env,
      });
    } finally {
      sandbox.cleanup();
    }
    const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(out);
    if (!match) throw new Error(`pi-harness: cannot read the version of ${key} from: ${out.trim()}`);
    version = match[0];
  }
  cachedVersion = { key, version };
  return version;
}

/**
 * Built Pi extension bundle, e.g. `builtExtension("bridge")` -> dist/pi-extensions/bridge.mjs. Throws unless it is a
 * development build (`npm run build`): a production build (`npm run build:prod`, `npm run package`) compiles out the
 * test hooks the tests rely on, such as the web tools' endpoint overrides.
 */
export function builtExtension(name: string): string {
  const file = path.join(REPO_ROOT, "dist/pi-extensions", `${name}.mjs`);
  if (!fs.existsSync(file)) throw new Error(`pi-harness: ${file} does not exist. Run \`npm run build\` first.`);
  if (!isDevelopmentBuild(file)) {
    throw new Error(
      `pi-harness: ${file} is a production build (npm run build:prod or npm run package), which has no test hooks. ` +
        "Run `npm run build` first.",
    );
  }
  return file;
}

/** esbuild.mjs links a source map in development builds only (`sourcemap: production ? false : "linked"`). */
export function isDevelopmentBuild(file: string): boolean {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, "r");
  try {
    const tail = Buffer.alloc(Math.min(size, 512));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail.toString("utf8").includes(`//# sourceMappingURL=${path.basename(file)}.map`);
  } finally {
    fs.closeSync(fd);
  }
}

/** The stdio MCP test server (test/mocks/fake-mcp.mjs). */
export const FAKE_MCP_SERVER = path.join(REPO_ROOT, "test/mocks/fake-mcp.mjs");

/**
 * An `mcpServers` entry that runs the fake MCP server, e.g.
 * `mcpJson: { mcpServers: { notes: fakeMcpServerConfig({ exposure: "direct" }) } }`.
 */
export function fakeMcpServerConfig(
  options: {
    exposure?: "codemode" | "deferred" | "direct" | "hidden";
    env?: Record<string, string>;
    extra?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    command: process.execPath,
    args: [FAKE_MCP_SERVER],
    ...(options.env ? { env: options.env } : {}),
    ...(options.exposure ? { exposure: options.exposure } : {}),
    ...(options.extra ?? {}),
  };
}

// ---------------------------------------------------------------------------------------------------
// Safety guard
// ---------------------------------------------------------------------------------------------------

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Throws when `dir` is the developer's real Pi home (`~/.pi`) or anything inside it.
 * Every code path that starts Pi from a test goes through this.
 */
export function assertNotRealPiHome(dir: string, label = "directory"): void {
  const realHome = realpathOrSelf(os.userInfo().homedir);
  const candidates = [path.join(realHome, ".pi"), path.join(realpathOrSelf(os.homedir()), ".pi")];
  const resolved = realpathOrSelf(dir);
  for (const forbidden of candidates) {
    if (isInside(resolved, realpathOrSelf(forbidden))) {
      throw new Error(`pi-harness: refusing to use the real Pi home as ${label}: ${resolved}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Sandbox: temp agent dir + workspace + HOME
// ---------------------------------------------------------------------------------------------------

export interface MockModelOptions {
  /** Provider key in models.json. Default "mock". */
  provider?: string;
  /** Model id. Default "mock-model". */
  id?: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: string[];
  /** Extra / overriding `compat` flags (merged over the llama.cpp defaults). */
  compat?: Record<string, unknown>;
  apiKey?: string;
}

export interface PiSandboxOptions {
  /** OpenAI base URL of the mock server (`…/v1`). Used to generate models.json. */
  baseUrl?: string;
  model?: MockModelOptions;
  /** Replaces the generated models.json entirely. */
  modelsJson?: unknown;
  /** Merged over the generated settings.json. */
  settings?: Record<string, unknown>;
  /** Written as `<agentDir>/mcp.json` when given. */
  mcpJson?: unknown;
  /** Extra files inside the agent dir (relative path -> content). */
  agentFiles?: Record<string, string>;
  /** Files inside the workspace (relative path -> content). */
  files?: Record<string, string>;
  /** Extra environment for Pi. `undefined` removes a variable. */
  env?: Record<string, string | undefined>;
}

export interface PiSandbox {
  root: string;
  agentDir: string;
  cwd: string;
  home: string;
  /**
   * Environment to spawn Pi with (hermetic: no real HOME, no provider keys). Every proxy variable points at a closed
   * local port, so nothing but localhost (the mock servers) can be reached: a request that would go out fails.
   */
  env: NodeJS.ProcessEnv;
  /** Writes a file inside the workspace and returns its absolute path. */
  writeFile(relativePath: string, content: string): string;
  readFile(relativePath: string): string;
  cleanup(): void;
}

/** llama.cpp-style compat flags; the same values Pi's built-in llama.cpp provider uses. */
export const LLAMA_CPP_COMPAT = {
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: "max_tokens",
} as const;

export function mockModelsJson(baseUrl: string, model: MockModelOptions = {}): unknown {
  return {
    providers: {
      [model.provider ?? "mock"]: {
        baseUrl,
        api: "openai-completions",
        apiKey: model.apiKey ?? "none",
        compat: { ...LLAMA_CPP_COMPAT, ...(model.compat ?? {}) },
        models: [
          {
            id: model.id ?? "mock-model",
            name: model.name ?? "Mock Model",
            reasoning: model.reasoning ?? false,
            ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
            input: model.input ?? ["text"],
            contextWindow: model.contextWindow ?? 32_768,
            maxTokens: model.maxTokens ?? 4_096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
}

const PASSTHROUGH_ENV = [
  "PATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "SHELL",
  "SystemRoot",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
];

/**
 * Blocks the network for Pi and what it starts, except localhost: Pi's HTTP client (undici's EnvHttpProxyAgent) and
 * tools such as curl send every other request to this proxy, and nothing listens on port 9 (discard).
 */
export const OFFLINE_PROXY_ENV: Readonly<Record<string, string>> = {
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
  http_proxy: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost,::1",
  no_proxy: "127.0.0.1,localhost,::1",
};

export function createPiSandbox(options: PiSandboxOptions = {}): PiSandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-")));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  for (const dir of [agentDir, cwd, home]) fs.mkdirSync(dir, { recursive: true });
  assertNotRealPiHome(agentDir, "agent dir");
  assertNotRealPiHome(cwd, "workspace");

  const model = options.model ?? {};
  const modelsJson = options.modelsJson ?? mockModelsJson(options.baseUrl ?? "http://127.0.0.1:9/v1", model);
  fs.writeFileSync(path.join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`);
  const settings = {
    defaultProvider: model.provider ?? "mock",
    defaultModel: model.id ?? "mock-model",
    defaultThinkingLevel: "off",
    ...(options.settings ?? {}),
  };
  fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
  if (options.mcpJson !== undefined) {
    fs.writeFileSync(path.join(agentDir, "mcp.json"), `${JSON.stringify(options.mcpJson, null, 2)}\n`);
  }

  const writeInto = (base: string, relativePath: string, content: string): string => {
    const target = path.join(base, relativePath);
    if (!isInside(target, base)) throw new Error(`pi-harness: path escapes the sandbox: ${relativePath}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };
  for (const [rel, content] of Object.entries(options.agentFiles ?? {})) writeInto(agentDir, rel, content);
  for (const [rel, content] of Object.entries(options.files ?? {})) writeInto(cwd, rel, content);

  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    ...OFFLINE_PROXY_ENV,
    TERM: "dumb",
  });
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  return {
    root,
    agentDir,
    cwd,
    home,
    env,
    writeFile: (rel, content) => writeInto(cwd, rel, content),
    readFile: (rel) => fs.readFileSync(path.join(cwd, rel), "utf8"),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }),
  };
}

export interface PiCliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Runs a one-shot Pi command (`pi mcp list --json`, `pi --list-models`, …) inside a sandbox. */
export function runPiCli(
  sandbox: PiSandbox,
  args: string[],
  options: { timeoutMs?: number; input?: string } = {},
): Promise<PiCliResult> {
  assertNotRealPiHome(String(sandbox.env.PI_CODING_AGENT_DIR ?? ""), "agent dir");
  return new Promise<PiCliResult>((resolve, reject) => {
    const pi = piCommand();
    const child = spawn(pi.command, [...pi.prefixArgs, ...args], { cwd: sandbox.cwd, env: sandbox.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`pi-harness: \`pi ${args.join(" ")}\` timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, options.timeoutMs ?? 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

// ---------------------------------------------------------------------------------------------------
// RPC harness
// ---------------------------------------------------------------------------------------------------

/** Any JSON record Pi writes to stdout that is not a command response. */
export interface PiRecord {
  type: string;
  [key: string]: unknown;
}

export interface PiResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface UiRequest extends PiRecord {
  type: "extension_ui_request";
  id: string;
  method: string;
}

export type UiResponsePayload = { value: string } | { confirmed: boolean } | { cancelled: true };

export interface PiHarnessOptions extends PiSandboxOptions {
  /** Reuse an existing sandbox (for restart tests). The harness then does not delete it on dispose. */
  sandbox?: PiSandbox;
  /** Extension files passed with `-e`. */
  extensions?: string[];
  /** Extra CLI arguments, appended after the generated ones. */
  args?: string[];
  /** "none" (default) passes `--no-session`; "persist" stores sessions under the temp agent dir. */
  session?: "none" | "persist";
  /**
   * Answers `extension_ui_request` dialogs automatically. Return `undefined` to leave a request pending
   * (answer it later with `respondUi`).
   */
  onUiRequest?: (request: UiRequest) => UiResponsePayload | undefined;
  /** Keep the temp directories after dispose (for debugging). */
  keep?: boolean;
  startupTimeoutMs?: number;
}

export interface WaitOptions {
  /** Only consider records at or after this index (see `mark()`). Default 0: all records so far. */
  since?: number;
  timeoutMs?: number;
}

export interface PromptOutcome {
  /** `data` of the prompt response (`{ disposition }`). */
  data: unknown;
  /** Records received from the moment the prompt was sent until `agent_settled`. */
  records: PiRecord[];
  /** Concatenated `text_delta`s of those records. */
  text: string;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

export class PiHarness {
  /** Every non-response record received so far, in order. */
  readonly records: PiRecord[] = [];
  /** Lines on stdout that were not valid JSON (should stay empty). */
  readonly invalidLines: string[] = [];
  /** Everything Pi wrote to stderr. */
  stderr = "";
  readonly sandbox: PiSandbox;
  /** Resolves when the process has exited. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, { resolve: (r: PiResponse) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(record: PiRecord) => void>();
  private readonly ownsSandbox: boolean;
  private readonly keep: boolean;
  private readonly onUiRequest: PiHarnessOptions["onUiRequest"];
  private nextId = 1;
  private lastPromptMark = 0;
  private hasExited = false;
  private disposed = false;

  /** Starts Pi in RPC mode and resolves once it answers `get_state`. */
  static async start(options: PiHarnessOptions = {}): Promise<PiHarness> {
    const harness = new PiHarness(options);
    try {
      await harness.request({ type: "get_state" }, options.startupTimeoutMs ?? 20_000);
    } catch (error) {
      const stderr = harness.stderr.trim();
      await harness.dispose();
      throw new Error(`pi-harness: Pi did not start: ${String(error)}${stderr ? `\nstderr:\n${stderr}` : ""}`);
    }
    return harness;
  }

  private constructor(options: PiHarnessOptions) {
    this.ownsSandbox = options.sandbox === undefined;
    this.sandbox = options.sandbox ?? createPiSandbox(options);
    this.keep = options.keep ?? false;
    this.onUiRequest = options.onUiRequest;
    assertNotRealPiHome(String(this.sandbox.env.PI_CODING_AGENT_DIR ?? ""), "agent dir");
    assertNotRealPiHome(this.sandbox.cwd, "workspace");

    const pi = piCommand();
    const args = [
      ...pi.prefixArgs,
      "--mode",
      "rpc",
      ...((options.session ?? "none") === "none" ? ["--no-session"] : []),
      ...(options.extensions ?? []).flatMap((file) => ["-e", file]),
      ...(options.args ?? []),
    ];
    this.child = spawn(pi.command, args, { cwd: this.sandbox.cwd, env: this.sandbox.env });
    this.exited = new Promise((resolve) => {
      this.child.on("close", (code, signal) => {
        this.hasExited = true;
        for (const waiter of this.pending.values()) {
          waiter.reject(new Error(`pi-harness: Pi exited (code ${code}, signal ${signal}) before answering`));
        }
        this.pending.clear();
        this.dispatch({ type: "__exit__", code, signal });
        resolve({ code, signal });
      });
    });
    this.child.on("error", (error) => {
      this.stderr += `\n[spawn error] ${String(error)}`;
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.child.stdin.on("error", () => {
      // EPIPE after the process died; the exit handler reports it.
    });
    readLines(this.child.stdout, (line) => this.onLine(line));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get cwd(): string {
    return this.sandbox.cwd;
  }

  get agentDir(): string {
    return this.sandbox.agentDir;
  }

  // -- commands -------------------------------------------------------------------------------------

  /** Sends a command and resolves with its response (successful or not). */
  send(command: { type: string; [key: string]: unknown }, timeoutMs = 15_000): Promise<PiResponse> {
    if (this.hasExited) return Promise.reject(new Error("pi-harness: Pi has exited"));
    const id = typeof command.id === "string" ? command.id : `t${this.nextId++}`;
    return new Promise<PiResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi-harness: no response to ${command.type} (${id}) within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(toJsonLine({ ...command, id }));
    });
  }

  /** Like `send`, but throws when the response is not successful and returns `data`. */
  async request<T = unknown>(command: { type: string; [key: string]: unknown }, timeoutMs?: number): Promise<T> {
    const response = await this.send(command, timeoutMs);
    if (!response.success) throw new Error(`pi-harness: ${command.type} failed: ${response.error ?? "unknown error"}`);
    return response.data as T;
  }

  /** Writes one raw line to Pi's stdin (for malformed-input tests and extension UI responses). */
  writeRaw(line: string): void {
    this.child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  /** Sends a prompt. Resolves when Pi has accepted it (not when the run is finished). */
  async prompt(message: string, extra: Record<string, unknown> = {}): Promise<{ data: unknown; mark: number }> {
    const mark = this.mark();
    this.lastPromptMark = mark;
    const data = await this.request({ type: "prompt", message, ...extra });
    return { data, mark };
  }

  /** Waits for `agent_settled` (by default: the first one after the latest `prompt()` call). */
  waitForSettled(options: WaitOptions = {}): Promise<PiRecord> {
    return this.waitFor((record) => record.type === "agent_settled", { since: this.lastPromptMark, ...options });
  }

  /** Sends a prompt and waits until Pi will not continue on its own. */
  async promptAndSettle(
    message: string,
    options: WaitOptions & { extra?: Record<string, unknown> } = {},
  ): Promise<PromptOutcome> {
    const { data, mark } = await this.prompt(message, options.extra);
    await this.waitForSettled({ since: mark, timeoutMs: options.timeoutMs });
    const records = this.records.slice(mark);
    return { data, records, text: collectText(records) };
  }

  /** Answers an `extension_ui_request` dialog. */
  respondUi(id: string, payload: UiResponsePayload): void {
    this.child.stdin.write(toJsonLine({ type: "extension_ui_response", id, ...payload }));
  }

  // -- events ---------------------------------------------------------------------------------------

  /** Current length of `records`; pass it as `since` to look only at what happens next. */
  mark(): number {
    return this.records.length;
  }

  /** Subscribes to records as they arrive. Returns an unsubscribe function. */
  onEvent(listener: (record: PiRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves with the first record (at or after `since`) that satisfies the predicate. */
  waitFor<T extends PiRecord = PiRecord>(
    predicate: (record: PiRecord) => boolean,
    options: WaitOptions = {},
  ): Promise<T> {
    const since = options.since ?? 0;
    const timeoutMs = options.timeoutMs ?? 15_000;
    for (let i = since; i < this.records.length; i++) {
      const record = this.records[i];
      if (record && predicate(record)) return Promise.resolve(record as T);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        const seen = this.records.slice(since).map((record) => record.type);
        reject(
          new Error(
            `pi-harness: waitFor timed out after ${timeoutMs} ms. Records since mark: [${seen.join(", ")}]` +
              (this.stderr.trim() ? `\nstderr:\n${this.stderr.trim()}` : ""),
          ),
        );
      }, timeoutMs);
      const unsubscribe = this.onEvent((record) => {
        if (record.type === "__exit__") {
          clearTimeout(timer);
          unsubscribe();
          reject(new Error(`pi-harness: Pi exited while waiting.\nstderr:\n${this.stderr.trim()}`));
          return;
        }
        if (predicate(record)) {
          clearTimeout(timer);
          unsubscribe();
          resolve(record as T);
        }
      });
    });
  }

  /** Waits for the next `extension_ui_request` matching the predicate. */
  waitForUi(predicate: (request: UiRequest) => boolean = () => true, options: WaitOptions = {}): Promise<UiRequest> {
    return this.waitFor<UiRequest>(
      (record) => record.type === "extension_ui_request" && predicate(record as UiRequest),
      options,
    );
  }

  /** Async iterator over records as they arrive (starting with the ones already received at `since`). */
  async *events(since = 0): AsyncGenerator<PiRecord, void, void> {
    let index = since;
    while (true) {
      while (index < this.records.length) {
        const record = this.records[index++];
        if (record) yield record;
      }
      if (this.hasExited) return;
      await new Promise<void>((resolve) => {
        const unsubscribe = this.onEvent(() => {
          unsubscribe();
          resolve();
        });
      });
    }
  }

  /** `extension_ui_request` records received so far. */
  get uiRequests(): UiRequest[] {
    return this.records.filter((record): record is UiRequest => record.type === "extension_ui_request");
  }

  // -- lifecycle ------------------------------------------------------------------------------------

  kill(signal: NodeJS.Signals = "SIGKILL"): void {
    this.child.kill(signal);
  }

  /** Closes stdin (Pi's orderly shutdown), escalates to SIGTERM and SIGKILL, then removes the temp dirs. */
  async dispose(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.disposed) {
      this.disposed = true;
      if (!this.hasExited) {
        this.child.stdin.end();
        if (!(await this.exitedWithin(3_000))) {
          this.child.kill("SIGTERM");
          if (!(await this.exitedWithin(1_500))) this.child.kill("SIGKILL");
        }
      }
    }
    const result = await this.exited;
    if (this.ownsSandbox && !this.keep) this.sandbox.cleanup();
    return result;
  }

  private exitedWithin(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void this.exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  // -- internals ------------------------------------------------------------------------------------

  private onLine(line: string): void {
    if (line.length === 0) return;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      this.invalidLines.push(line);
      return;
    }
    if (record === null || typeof record !== "object" || typeof (record as { type?: unknown }).type !== "string") {
      this.invalidLines.push(line);
      return;
    }
    const typed = record as PiRecord;
    if (typed.type === "response") {
      const response = typed as unknown as PiResponse;
      const waiter = response.id === undefined ? undefined : this.pending.get(response.id);
      if (waiter && response.id !== undefined) {
        this.pending.delete(response.id);
        waiter.resolve(response);
        return;
      }
      // A response nobody asked for (e.g. the `parse` error response): keep it visible to tests.
    }
    this.dispatch(typed);
    if (typed.type === "extension_ui_request" && this.onUiRequest && DIALOG_METHODS.has(String(typed.method))) {
      const answer = this.onUiRequest(typed as UiRequest);
      if (answer !== undefined) this.respondUi(String(typed.id), answer);
    }
  }

  private dispatch(record: PiRecord): void {
    this.records.push(record);
    for (const listener of [...this.listeners]) listener(record);
  }
}

// ---------------------------------------------------------------------------------------------------
// Record helpers
// ---------------------------------------------------------------------------------------------------

/** Event types in order, e.g. to assert on sequencing. */
export function recordTypes(records: PiRecord[]): string[] {
  return records.map((record) => record.type);
}

type AssistantEvent = { type?: string; delta?: string };

/** `assistantMessageEvent` payloads of `message_update` records. */
export function assistantEvents(records: PiRecord[]): AssistantEvent[] {
  return records
    .filter((record) => record.type === "message_update")
    .map((record) => (record.assistantMessageEvent ?? {}) as AssistantEvent);
}

/** Concatenated assistant text deltas. */
export function collectText(records: PiRecord[]): string {
  return assistantEvents(records)
    .filter((event) => event.type === "text_delta")
    .map((event) => event.delta ?? "")
    .join("");
}

/** Concatenated thinking deltas. */
export function collectThinking(records: PiRecord[]): string {
  return assistantEvents(records)
    .filter((event) => event.type === "thinking_delta")
    .map((event) => event.delta ?? "")
    .join("");
}
