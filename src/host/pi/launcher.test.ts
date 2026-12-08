import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_PI_CLI, type FakePiScript, fake, fakePiCommand } from "../../../test/mocks/fake-pi";
import { type PiConnection, PiConnectionClosedError, type PiExitInfo, type PiLaunchOptions } from "../ports";
import {
  buildPiArgs,
  createPiLauncherWith,
  ExtensionPathError,
  filterExtraArgs,
  hardenGitEnvironment,
  hasPiRewrittenSpace,
  isNoModelMessage,
  mergeEnvironment,
  PiLaunchError,
  piExtensionArguments,
  redactArgs,
  redactSecrets,
} from "./launcher";

const posixOnly = it.skipIf(process.platform === "win32");
const posixDescribe = describe.skipIf(process.platform === "win32");

const base: PiLaunchOptions = { cwd: "/w", extensions: [], trust: "ask" };

describe("buildPiArgs", () => {
  it("builds the RPC command line", () => {
    expect(buildPiArgs(base)).toEqual(["--mode", "rpc"]);
    expect(
      buildPiArgs({
        ...base,
        sessionFile: "/s/2026_abc.jsonl",
        trust: "approve",
        extensions: ["/ext/bridge.mjs", "/ext/web.mjs", "/ext/guard.mjs"],
      }),
    ).toEqual([
      "--mode",
      "rpc",
      "--session",
      "/s/2026_abc.jsonl",
      "--approve",
      "-e",
      "/ext/bridge.mjs",
      "-e",
      "/ext/web.mjs",
      "-e",
      "/ext/guard.mjs",
    ]);
    expect(buildPiArgs({ ...base, noSession: true, trust: "noApprove" })).toEqual([
      "--mode",
      "rpc",
      "--no-session",
      "--no-approve",
    ]);
  });

  it("appends the settings' extra args, then the launch's, without the flags the launcher owns", () => {
    const dropped: string[] = [];
    const args = buildPiArgs(
      { ...base, noSession: true, extraArgs: ["--thinking", "low", "--approve"] },
      ["--offline", "--mode", "json", "--mode=print", "-p", "--session", "/other.jsonl", "--model", "m"],
      (arg) => dropped.push(arg),
    );
    expect(args).toEqual(["--mode", "rpc", "--no-session", "--offline", "--model", "m", "--thinking", "low"]);
    expect(dropped).toEqual(["--mode", "--mode=print", "-p", "--session", "--approve"]);
  });

  it("passes everything after a literal -- through", () => {
    expect(filterExtraArgs(["--verbose", "--", "--mode", "x"])).toEqual(["--verbose", "--", "--mode", "x"]);
  });

  it("masks any credential option and credentials in logged text (security audit B-13)", () => {
    expect(
      redactArgs(["--auth-token", "t-1", "--password=p", "--client-secret", "s", "--session", "/s.jsonl"]),
    ).toEqual(["--auth-token", "***", "--password=***", "--client-secret", "***", "--session", "/s.jsonl"]);
    const log = redactSecrets(
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def token=abcd1234 {"access_token": "xyz98765"} https://user:pa55@host/x',
    );
    for (const secret of ["eyJhbGciOiJIUzI1NiJ9", "abcd1234", "xyz98765", "pa55"]) expect(log).not.toContain(secret);
    expect(redactSecrets("Signed in to docs as alice")).toBe("Signed in to docs as alice");
  });

  it("masks secrets in logged arguments", () => {
    expect(redactArgs(["--model", "m", "--api-key", "sk-123", "--api-key=sk-456"])).toEqual([
      "--model",
      "m",
      "--api-key",
      "***",
      "--api-key=***",
    ]);
  });
});

describe("mergeEnvironment", () => {
  it("layers process ← login shell ← settings ← launch", () => {
    const env = mergeEnvironment({
      platform: "darwin",
      processEnv: { PATH: "/usr/bin", LAYER: "process", ONLY_PROCESS: "1", UNSET: undefined },
      shellEnv: { PATH: "/opt/homebrew/bin:/usr/bin", LAYER: "shell" },
      settingsEnv: { LAYER: "settings", FROM_SETTINGS: "1" },
      launchEnv: { LAYER: "launch", PIA_BRIDGE_TOKEN: "token" },
    });
    expect(env).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin",
      LAYER: "launch",
      ONLY_PROCESS: "1",
      FROM_SETTINGS: "1",
      PIA_BRIDGE_TOKEN: "token",
    });
  });

  it("drops VS Code and Electron variables but keeps what the user set explicitly", () => {
    const env = mergeEnvironment({
      platform: "linux",
      processEnv: {
        ELECTRON_RUN_AS_NODE: "1",
        VSCODE_PID: "42",
        VSCODE_IPC_HOOK: "/tmp/x.sock",
        VSCODE_PORTABLE: "/portable",
        SNAP: "/snap/code",
        KEEP: "yes",
      },
      shellEnv: { VSCODE_RESOLVING_ENVIRONMENT: "1" },
      settingsEnv: { VSCODE_CUSTOM: "explicit" },
    });
    expect(env).toEqual({ VSCODE_PORTABLE: "/portable", KEEP: "yes", VSCODE_CUSTOM: "explicit" });
  });

  it("appends the binary's directory to PATH once", () => {
    expect(mergeEnvironment({ platform: "darwin", processEnv: { PATH: "/a:/b" }, appendPath: ["/c"] }).PATH).toBe(
      "/a:/b:/c",
    );
    expect(mergeEnvironment({ platform: "darwin", processEnv: { PATH: "/a:/b/" }, appendPath: ["/b"] }).PATH).toBe(
      "/a:/b/",
    );
    expect(mergeEnvironment({ platform: "darwin", processEnv: {}, appendPath: ["/c"] }).PATH).toBe("/c");
  });

  it("treats Windows variable names case-insensitively (untested on Windows itself)", () => {
    const env = mergeEnvironment({
      platform: "win32",
      processEnv: { Path: "C:\\Windows", SystemRoot: "C:\\Windows" },
      shellEnv: { PATH: "C:\\shell-env-is-not-captured-on-windows-but-merged-if-given" },
      appendPath: ["C:\\Users\\me\\AppData\\Roaming\\npm"],
      settingsEnv: { systemroot: "D:\\Win" },
    });
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "PATH")).toEqual(["PATH"]);
    expect(env.PATH).toBe(
      "C:\\shell-env-is-not-captured-on-windows-but-merged-if-given;C:\\Users\\me\\AppData\\Roaming\\npm",
    );
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "SYSTEMROOT")).toEqual(["systemroot"]);
  });
});

describe("PATH for Pi (audit 2026-12-08, S-3)", () => {
  it("drops empty and relative entries, so a repository's own programs never run first", () => {
    const env = mergeEnvironment({
      platform: "darwin",
      processEnv: { PATH: ":/usr/bin::.:node_modules/.bin:./bin:/bin:", HOME: "/Users/me" },
    });
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("cleans every layer's PATH, including the settings' own", () => {
    const env = mergeEnvironment({
      platform: "linux",
      processEnv: { PATH: "/usr/bin" },
      shellEnv: { PATH: "bin:/opt/bin" },
      settingsEnv: { PATH: "node_modules/.bin:/usr/local/bin" },
      appendPath: ["/opt/pi/bin"],
    });
    expect(env.PATH).toBe("/usr/local/bin:/opt/pi/bin");
  });

  it("expands ~ like bash does, and drops it without a usable HOME", () => {
    expect(
      mergeEnvironment({ platform: "darwin", processEnv: { PATH: "~/bin:~:/usr/bin:~other/bin", HOME: "/Users/me/" } })
        .PATH,
    ).toBe("/Users/me/bin:/Users/me:/usr/bin");
    expect(mergeEnvironment({ platform: "darwin", processEnv: { PATH: "~/bin:/usr/bin" } }).PATH).toBe("/usr/bin");
    expect(mergeEnvironment({ platform: "darwin", processEnv: { PATH: "~/bin:/usr/bin", HOME: "me" } }).PATH).toBe(
      "/usr/bin",
    );
  });

  it("removes PATH rather than leaving it empty (an empty PATH means the current folder)", () => {
    expect("PATH" in mergeEnvironment({ platform: "linux", processEnv: { PATH: ".:bin:" } })).toBe(false);
    expect("PATH" in mergeEnvironment({ platform: "linux", processEnv: {} })).toBe(false);
    expect(mergeEnvironment({ platform: "linux", processEnv: { PATH: "." }, appendPath: ["/opt/pi"] }).PATH).toBe(
      "/opt/pi",
    );
  });

  it("keeps Windows drive paths and shares, quoted or not, and drops relative ones", () => {
    const env = mergeEnvironment({
      platform: "win32",
      processEnv: {
        Path: 'C:\\Windows;;.;node_modules\\.bin;C:relative;\\rooted;"C:\\Program Files\\Git\\cmd";\\\\server\\tools;D:/x',
      },
    });
    expect(env.Path).toBe('C:\\Windows;"C:\\Program Files\\Git\\cmd";\\\\server\\tools;D:/x');
  });

  it("never appends a relative folder", () => {
    expect(mergeEnvironment({ platform: "linux", processEnv: { PATH: "/usr/bin" }, appendPath: ["bin"] }).PATH).toBe(
      "/usr/bin",
    );
  });
});

describe("extension paths with Unicode spaces (Pi rewrites them to ASCII spaces, audit M5)", () => {
  const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);
  const NBSP = String.fromCharCode(0xa0);
  const winFile = `C:\\Users\\Yamada${IDEOGRAPHIC_SPACE}Taro\\AppData\\Roaming\\Code\\x\\bridge.mjs`;

  it("tells which paths Pi would rewrite", () => {
    expect(hasPiRewrittenSpace(winFile)).toBe(true);
    expect(hasPiRewrittenSpace(`a${NBSP}b`)).toBe(true);
    expect(hasPiRewrittenSpace("C:\\Program Files\\x")).toBe(false);
  });

  it("passes ordinary paths as they are, and a Windows path in its 8.3 short form", async () => {
    expect(await piExtensionArguments(["/a b/bridge.mjs"], { platform: "darwin" })).toEqual(["/a b/bridge.mjs"]);
    const shortPath = async () => "C:\\Users\\YAMADA~1\\AppData\\Roaming\\Code\\x\\bridge.mjs";
    expect(await piExtensionArguments([winFile, "C:\\ok.mjs"], { platform: "win32", shortPath })).toEqual([
      "C:\\Users\\YAMADA~1\\AppData\\Roaming\\Code\\x\\bridge.mjs",
      "C:\\ok.mjs",
    ]);
  });

  it("explains the cause when no form avoids the space", async () => {
    const posix = `/Users/Yamada${IDEOGRAPHIC_SPACE}Taro/x/bridge.mjs`;
    await expect(piExtensionArguments([posix], { platform: "darwin" })).rejects.toBeInstanceOf(ExtensionPathError);
    for (const shortPath of [async () => undefined, async () => winFile, async () => Promise.reject(new Error("x"))]) {
      const error = await piExtensionArguments([winFile], { platform: "win32", shortPath }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExtensionPathError);
      expect(error).toBeInstanceOf(PiLaunchError);
      expect((error as ExtensionPathError).message).toMatch(/non-ASCII space/);
      expect((error as ExtensionPathError).extensionDir).toBe(winFile.slice(0, winFile.lastIndexOf("\\")));
    }
  });
});

describe("environment()", () => {
  it("is what Pi gets (login shell, then the setting), also while no Pi binary is found", async () => {
    const launcher = createPiLauncherWith(
      {
        getSettings: () => ({ path: "/nowhere/pi", extraArgs: [], env: { PI_CODING_AGENT_DIR: "/from/setting" } }),
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        minimumVersion: "1.0.0",
      },
      {
        platform: "linux",
        processEnv: { PATH: "/usr/bin", FROM: "process" },
        loadShellEnv: async () => ({ FROM: "shell", PI_CODING_AGENT_SESSION_DIR: "/from/shell" }),
        knownDirs: async () => [],
      },
    );
    expect(await launcher.environment()).toEqual({
      PATH: "/usr/bin",
      FROM: "shell",
      PI_CODING_AGENT_SESSION_DIR: "/from/shell",
      PI_CODING_AGENT_DIR: "/from/setting",
    });
    expect(await launcher.cliEnvironment()).toBeUndefined();
  });
});

describe("hardenGitEnvironment (audit A-3)", () => {
  it("adds the git settings, after the user's own GIT_CONFIG_COUNT entries", () => {
    expect(hardenGitEnvironment({ PATH: "/bin" }, "darwin")).toEqual({
      PATH: "/bin",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
      GIT_CONFIG_VALUE_0: "explicit",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    });
    const mine = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "true" };
    expect(hardenGitEnvironment(mine, "linux")).toEqual({
      ...mine,
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_1: "safe.bareRepository",
      GIT_CONFIG_VALUE_1: "explicit",
      GIT_CONFIG_KEY_2: "core.fsmonitor",
      GIT_CONFIG_VALUE_2: "false",
    });
    expect(mine.GIT_CONFIG_COUNT).toBe("1"); // not modified in place
  });

  it("replaces a count git could not read, and matches Windows names case-insensitively", () => {
    expect(hardenGitEnvironment({ GIT_CONFIG_COUNT: "two" }, "linux")).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
    });
    const win = hardenGitEnvironment(
      { git_config_count: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" },
      "win32",
    );
    expect(Object.keys(win).filter((k) => k.toUpperCase() === "GIT_CONFIG_COUNT")).toEqual(["git_config_count"]);
    expect(win).toMatchObject({ git_config_count: "3", GIT_CONFIG_KEY_1: "safe.bareRepository" });
  });
});

describe("isNoModelMessage", () => {
  it("recognizes Pi's no-model startup errors", () => {
    expect(isNoModelMessage("No models available. Use /login to log into a provider")).toBe(true);
    expect(isNoModelMessage("No model selected.\n\nUse /login")).toBe(true);
    expect(isNoModelMessage("Failed to load extension /x.mjs")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Launching the fake Pi as a real child process
// ---------------------------------------------------------------------------------------------------------

posixDescribe("launcher with the fake Pi", () => {
  let root: string;
  const cleanups: Array<() => void | Promise<void>> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-launcher-"));
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeLogger() {
    return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  /** An executable `pi` that runs the fake Pi (and counts its runs when PIA_TEST_COUNTER is set). */
  function fakePiBinary(): string {
    const file = path.join(root, "bin", "pi");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        "#!/bin/sh",
        'if [ -n "$PIA_TEST_COUNTER" ]; then echo run >> "$PIA_TEST_COUNTER"; fi',
        `exec "${process.execPath}" "${FAKE_PI_CLI}" "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return file;
  }

  function setup(
    script: FakePiScript,
    options: {
      settingsEnv?: Record<string, string>;
      shellEnv?: Record<string, string>;
      extraArgs?: string[];
      startupTimeoutMs?: number;
      binary?: string;
    } = {},
  ) {
    const command = fakePiCommand(script);
    cleanups.push(() => command.cleanup());
    const logger = makeLogger();
    const binary = options.binary ?? fakePiBinary();
    const launcher = createPiLauncherWith(
      {
        getSettings: () => ({
          path: binary,
          extraArgs: options.extraArgs ?? [],
          env: { ...command.env, ...(options.settingsEnv ?? {}) },
        }),
        logger,
        minimumVersion: "1.0.0",
      },
      {
        homedir: path.join(root, "home"),
        processEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", PI_LAYER: "process", ELECTRON_RUN_AS_NODE: "1" },
        loadShellEnv: async () => options.shellEnv,
        knownDirs: async () => [],
        startupTimeoutMs: options.startupTimeoutMs ?? 10_000,
        shutdown: { graceMs: 2_000, terminateMs: 1_000 },
      },
    );
    return { launcher, logger, binary };
  }

  function track(connection: PiConnection): PiConnection {
    cleanups.push(() => connection.dispose());
    return connection;
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it("locates the binary, caches it, and forgets it on invalidate", async () => {
    const counter = path.join(root, "runs.txt");
    const { launcher, binary } = setup({ version: "1.0.2" }, { settingsEnv: { PIA_TEST_COUNTER: counter } });
    const runs = () => fs.readFileSync(counter, "utf8").trim().split("\n").length;
    expect(await launcher.locate()).toEqual({
      ok: true,
      binary: { path: binary, version: "1.0.2", source: "setting" },
    });
    await launcher.locate();
    expect(runs()).toBe(1);
    launcher.invalidate();
    await launcher.locate();
    expect(runs()).toBe(2);
  });

  it("does not cache a failure", async () => {
    const binary = path.join(root, "bin", "pi");
    const { launcher } = setup({}, { binary });
    expect(await launcher.locate()).toMatchObject({ ok: false, failure: { reason: "notExecutable", path: binary } });
    fakePiBinary(); // installed later, without a settings change
    expect(await launcher.locate()).toMatchObject({ ok: true, binary: { path: binary } });
  });

  it("does not start Pi with an extension path Pi would rewrite, and says why", async () => {
    const space = String.fromCharCode(0x3000);
    const { launcher } = setup({});
    const failure = await launcher
      .launch({ cwd: root, extensions: [path.join(root, `data${space}dir`, "bridge.mjs")], trust: "ask" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExtensionPathError);
    expect((failure as PiLaunchError).reason).toBe("spawn");
    expect((failure as PiLaunchError).message).toContain(`data${space}dir`);
  });

  it("starts Pi with the right arguments and environment", async () => {
    const { launcher, logger } = setup(
      {},
      {
        shellEnv: { PI_LAYER: "shell", PI_FROM_SHELL: "1" },
        settingsEnv: { PI_LAYER: "settings" },
        extraArgs: ["--offline", "--approve"],
      },
    );
    const connection = track(
      await launcher.launch({
        cwd: root,
        sessionFile: path.join(root, "session.jsonl"),
        extensions: ["/ext/bridge.mjs", "/ext/guard.mjs"],
        trust: "noApprove",
        env: { PI_LAYER: "launch", PIA_BRIDGE_TOKEN: "tok_0123456789abcdef" },
        extraArgs: ["--thinking", "low"],
      }),
    );
    expect(connection.alive).toBe(true);
    expect(connection.pid).toEqual(expect.any(Number));
    const received = (await connection.request("__received" as "get_state", {})) as unknown as {
      argv: string[];
      env: Record<string, string>;
    };
    expect(received.argv).toEqual([
      "--mode",
      "rpc",
      "--session",
      path.join(root, "session.jsonl"),
      "--no-approve",
      "-e",
      "/ext/bridge.mjs",
      "-e",
      "/ext/guard.mjs",
      "--offline",
      "--thinking",
      "low",
    ]);
    expect(received.env).toMatchObject({
      PI_LAYER: "launch",
      PI_FROM_SHELL: "1",
      PIA_BRIDGE_TOKEN: "tok_0123456789abcdef",
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('"--approve"'));
    // Security audit A-3: the git hardening comes last, over every layer.
    expect(received.env).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
      GIT_CONFIG_VALUE_0: "explicit",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    });
  });

  it("delivers the startup traffic that precedes the first response", async () => {
    const { launcher } = setup({
      startup: [
        fake.ui({ id: "hello", method: "setStatus", statusKey: "pia", statusText: '{"v":1}' }),
        fake.emit({ type: "extension_error", extensionPath: "/x.mjs", event: "session_start", error: "e" }),
      ],
    });
    const connection = track(await launcher.launch({ ...base, cwd: root, noSession: true }));
    const seen: string[] = [];
    connection.onUiRequest((request) => seen.push(`ui:${request.id}`));
    connection.onEvent((event) => seen.push(`event:${event.type}`));
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(["ui:hello", "event:extension_error"]);
  });

  it("rejects with the exit code and stderr when Pi exits during startup", async () => {
    const { launcher } = setup({
      failStartup: { code: 1, stderr: "Error: Failed to load extension /missing/bridge.mjs\n" },
    });
    const error = await launcher.launch({ ...base, cwd: root, noSession: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PiLaunchError);
    expect(error).toMatchObject({ reason: "exited", exitCode: 1, noModel: false });
    expect((error as Error).message).toContain("exit code 1");
    expect((error as Error).message).toContain("Failed to load extension /missing/bridge.mjs");
  });

  it("flags the no-model exit so the caller can show onboarding", async () => {
    // --version must still work, so the failure is scripted only for RPC mode via the startup actions.
    const { launcher } = setup({
      startup: [
        fake.stderr("No models available. Use /login to log into a provider via OAuth or API key.\n"),
        fake.exit(1),
      ],
    });
    const error = await launcher.launch({ ...base, cwd: root, noSession: true }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "exited", exitCode: 1, noModel: true });
  });

  it("rejects when the binary cannot be located, and on contradictory options", async () => {
    const missing = path.join(root, "nowhere", "pi");
    const { launcher } = setup({}, { binary: missing });
    const error = await launcher.launch({ ...base, cwd: root }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "locate", locateFailure: { reason: "notExecutable", path: missing } });

    const ok = setup({});
    const invalid = await ok.launcher
      .launch({ ...base, cwd: root, sessionFile: "/s.jsonl", noSession: true })
      .catch((e: unknown) => e);
    expect(invalid).toMatchObject({ reason: "invalidOptions" });
  });

  it("re-locates after the binary disappeared", async () => {
    const { launcher, binary } = setup({});
    expect((await launcher.locate()).ok).toBe(true);
    // Replace the wrapper by one whose interpreter is gone: the spawn itself fails.
    fs.writeFileSync(binary, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    const error = await launcher.launch({ ...base, cwd: root, noSession: true }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "spawn" });
    expect((error as Error).message).toContain("ENOENT");
    // The cache was invalidated, so the broken binary is reported on the next locate.
    expect(await launcher.locate()).toMatchObject({ ok: false, failure: { reason: "notExecutable" } });
  });

  it("stops a Pi that does not answer get_state in time", async () => {
    const { launcher } = setup({ responses: { get_state: { noResponse: true } } }, { startupTimeoutMs: 300 });
    const error = await launcher.launch({ ...base, cwd: root, noSession: true }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "timeout" });
    expect((error as Error).message).toContain("300 ms");
  });

  it("rejects pending requests when the process crashes", async () => {
    const { launcher } = setup({
      responses: { get_tree: { noResponse: true, actions: [fake.delay(50), fake.crash("fatal: simulated crash\n")] } },
    });
    const connection = track(await launcher.launch({ ...base, cwd: root, noSession: true }));
    const exits: PiExitInfo[] = [];
    connection.onExit((info) => exits.push(info));
    const error = await connection.request("get_tree", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PiConnectionClosedError);
    expect((error as Error).message).toContain("fatal: simulated crash");
    await vi.waitFor(() => expect(exits).toHaveLength(1));
    expect(exits[0]).toMatchObject({ signal: "SIGKILL", expected: false });
    expect(exits[0]?.stderrTail).toContain("fatal: simulated crash");
  });

  posixOnly("disposes idempotently and leaves no process behind", async () => {
    const { launcher } = setup({});
    const connection = await launcher.launch({ ...base, cwd: root, noSession: true });
    const pid = connection.pid as number;
    expect(isAlive(pid)).toBe(true);
    const exits: PiExitInfo[] = [];
    connection.onExit((info) => exits.push(info));
    const first = connection.dispose();
    expect(connection.dispose()).toBe(first);
    await first;
    await connection.dispose();
    expect(exits).toEqual([{ code: 0, signal: null, expected: true, stderrTail: "" }]);
    expect(isAlive(pid)).toBe(false);
    expect(connection.alive).toBe(false);
  });
});
