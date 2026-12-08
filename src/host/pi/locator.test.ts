import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareVersions,
  executableNames,
  isAtLeast,
  knownDirectories,
  type LocatorEnvironment,
  locatePi,
  parseCmdShim,
  parsePs1Shim,
  parseVersion,
  pathDirectories,
  RECOMMENDED_PI_VERSION,
  resolveCommand,
  shouldRecommendPiUpdate,
  splitPathList,
  type Version,
} from "./locator";

const posixOnly = it.skipIf(process.platform === "win32");

function v(text: string): Version {
  const parsed = parseVersion(text);
  if (!parsed) throw new Error(`unparseable ${text}`);
  return parsed;
}

describe("version parsing and comparison", () => {
  it("finds the version in typical --version output", () => {
    expect(parseVersion("1.0.2\n")?.text).toBe("1.0.2");
    expect(parseVersion("pi v1.7.0")?.text).toBe("1.7.0");
    expect(parseVersion("pi-coding-agent 10.20.30 (node 22)")).toMatchObject({ major: 10, minor: 20, patch: 30 });
    expect(parseVersion("1.2.0-beta.1")).toMatchObject({ prerelease: ["beta", "1"], text: "1.2.0-beta.1" });
    expect(parseVersion("no version here")).toBeUndefined();
    expect(parseVersion("1.2")).toBeUndefined();
  });

  it("orders versions like semver", () => {
    expect(compareVersions(v("1.0.2"), v("1.0.0"))).toBe(1);
    expect(compareVersions(v("1.10.0"), v("1.9.9"))).toBe(1);
    expect(compareVersions(v("2.0.0"), v("2.0.0"))).toBe(0);
    // The precedence example from the semver specification.
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareVersions(v(ordered[i] as string), v(ordered[i + 1] as string))).toBe(-1);
      expect(compareVersions(v(ordered[i + 1] as string), v(ordered[i] as string))).toBe(1);
    }
  });

  it("checks a minimum", () => {
    expect(isAtLeast("1.0.2", "1.0.0")).toBe(true);
    expect(isAtLeast("1.0.0", "1.0.0")).toBe(true);
    expect(isAtLeast("0.99.0", "1.0.0")).toBe(false);
    expect(isAtLeast("1.0.0-rc.1", "1.0.0")).toBe(false);
    expect(isAtLeast("garbage", "1.0.0")).toBe(false);
  });

  it("recommends an update once per Pi version before 1.8.0 (audit L-2)", () => {
    expect(RECOMMENDED_PI_VERSION).toBe("1.8.0");
    expect(shouldRecommendPiUpdate("1.0.2", undefined)).toBe(true);
    expect(shouldRecommendPiUpdate("1.7.9", "1.0.2")).toBe(true);
    expect(shouldRecommendPiUpdate("1.0.2", "1.0.2")).toBe(false);
    expect(shouldRecommendPiUpdate("1.8.0", undefined)).toBe(false);
    expect(shouldRecommendPiUpdate("2.0.0", undefined)).toBe(false);
    expect(shouldRecommendPiUpdate("garbage", undefined)).toBe(false);
  });
});

describe("Windows shim parsing (pure; untested on a real Windows machine)", () => {
  const dir = "C:\\Users\\me\\AppData\\Roaming\\npm";

  it("reads the CLI script from an npm .cmd shim", () => {
    const shim = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
    ].join("\r\n");
    expect(parseCmdShim(shim, dir)).toBe(
      `${dir}\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js`,
    );
  });

  it("reads the CLI script from a pnpm .cmd shim", () => {
    const shim = [
      "@SETLOCAL",
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\..\\pnpm-global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
      ") ELSE (",
      '  node  "%~dp0\\..\\pnpm-global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
      ")",
    ].join("\r\n");
    expect(parseCmdShim(shim, "C:\\pnpm\\bin")).toBe(
      "C:\\pnpm\\pnpm-global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js",
    );
  });

  it("reads the CLI script from an npm .ps1 shim", () => {
    const shim = [
      "#!/usr/bin/env pwsh",
      "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
      'if (Test-Path "$basedir/node$exe") {',
      '  & "$basedir/node$exe"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" $args',
      "}",
    ].join("\n");
    expect(parsePs1Shim(shim, dir)).toBe(
      `${dir}\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js`,
    );
  });

  it("returns undefined for something that is not a shim", () => {
    expect(parseCmdShim("@echo hello", dir)).toBeUndefined();
    expect(parsePs1Shim("Write-Host hi", dir)).toBeUndefined();
  });

  it("lists executable names from PATHEXT and splits Windows PATH lists", () => {
    expect(executableNames("pi", "win32", { PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS" })).toEqual([
      "pi.com",
      "pi.exe",
      "pi.bat",
      "pi.cmd",
      "pi.ps1",
    ]);
    expect(executableNames("pi", "linux", {})).toEqual(["pi"]);
    expect(splitPathList('C:\\a;"C:\\b c";;C:\\d', "win32")).toEqual(["C:\\a", "C:\\b c", "C:\\d"]);
    expect(splitPathList("/a::/b", "darwin")).toEqual(["/a", "/b"]);
  });

  it("searches absolute PATH folders only (security audit B-10)", () => {
    expect(pathDirectories("node_modules/.bin:/usr/bin:.:bin:/opt/x", "darwin")).toEqual(["/usr/bin", "/opt/x"]);
    expect(pathDirectories('C:\\a;.\\bin;"C:\\b c";\\\\srv\\share;D:/x;bin', "win32")).toEqual([
      "C:\\a",
      "C:\\b c",
      "D:/x",
    ]);
  });
});

describe("locatePi", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-locator-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function dir(name: string): string {
    const full = path.join(root, name);
    fs.mkdirSync(full, { recursive: true });
    return full;
  }

  /** A `pi` that prints `output` for --version (and exits with `code`). */
  function fakePi(directory: string, output: string, code = 0, name = "pi"): string {
    const file = path.join(directory, name);
    fs.writeFileSync(file, `#!/bin/sh\necho "${output}"\nexit ${code}\n`, { mode: 0o755 });
    return file;
  }

  function locator(overrides: Partial<LocatorEnvironment> & { path?: string[]; known?: string[] } = {}) {
    const { path: pathDirs = [], known = [], ...rest } = overrides;
    return {
      platform: process.platform,
      homedir: dir("home"),
      env: { PATH: pathDirs.join(path.delimiter) },
      loginShellEnv: async () => undefined,
      versionEnv: async () => ({ PATH: process.env.PATH ?? "" }),
      knownDirs: async () => known,
      versionTimeoutMs: 5_000,
      ...rest,
    } satisfies LocatorEnvironment;
  }

  posixOnly("never runs a pi found through a relative PATH entry (security audit B-10)", async () => {
    const repo = dir("repo");
    fakePi(dir("repo/node_modules/.bin"), "6.6.6");
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      const result = await locatePi("", "1.0.0", locator({ path: ["node_modules/.bin"] }));
      expect(result.ok).toBe(false);
    } finally {
      process.chdir(cwd);
    }
  });

  posixOnly("uses the setting when it is set", async () => {
    const pi = fakePi(dir("custom"), "1.2.3");
    const other = fakePi(dir("onpath"), "9.9.9");
    const result = await locatePi(pi, "1.0.0", locator({ path: [path.dirname(other)] }));
    expect(result).toEqual({
      ok: true,
      binary: { path: pi, version: "1.2.3", source: "setting" },
      command: { command: pi, prefixArgs: [] },
    });
  });

  posixOnly("reports a setting that points nowhere instead of searching elsewhere", async () => {
    const other = fakePi(dir("onpath"), "1.0.2");
    const missing = path.join(root, "missing", "pi");
    const result = await locatePi(missing, "1.0.0", locator({ path: [path.dirname(other)] }));
    expect(result).toEqual({
      ok: false,
      failure: { reason: "notExecutable", path: missing, detail: "the file does not exist" },
    });
  });

  posixOnly("rejects a relative setting and looks up a bare command name", async () => {
    expect(await locatePi("./pi", "1.0.0", locator())).toMatchObject({
      ok: false,
      failure: { reason: "notExecutable", detail: "the path must be absolute" },
    });
    const custom = fakePi(dir("bin"), "1.4.0", 0, "pi-nightly");
    const result = await locatePi("pi-nightly", "1.0.0", locator({ path: [path.dirname(custom)] }));
    expect(result).toMatchObject({ ok: true, binary: { path: custom, version: "1.4.0", source: "setting" } });
  });

  posixOnly("reports a setting that is too old", async () => {
    const pi = fakePi(dir("old"), "0.99.0");
    const result = await locatePi(pi, "1.0.0", locator());
    expect(result).toEqual({
      ok: false,
      failure: { reason: "tooOld", found: { path: pi, version: "0.99.0", source: "setting" }, minimum: "1.0.0" },
    });
  });

  posixOnly("searches PATH in order and skips files that are not executable", async () => {
    const empty = dir("empty");
    const notExec = dir("notexec");
    fs.writeFileSync(path.join(notExec, "pi"), "#!/bin/sh\necho 5.0.0\n", { mode: 0o644 });
    const good = fakePi(dir("good"), "1.0.2");
    const loginShellEnv = vi.fn(async () => undefined);
    const result = await locatePi("", "1.0.0", locator({ path: [empty, notExec, path.dirname(good)], loginShellEnv }));
    expect(result).toMatchObject({ ok: true, binary: { path: good, version: "1.0.2", source: "path" } });
    // Found before the last step: the login shell was never needed.
    expect(loginShellEnv).not.toHaveBeenCalled();
  });

  posixOnly("prefers a usable Pi in a known location over an old one on PATH", async () => {
    const old = fakePi(dir("old"), "0.9.0");
    const fresh = fakePi(dir("known"), "1.7.0");
    const result = await locatePi("", "1.0.0", locator({ path: [path.dirname(old)], known: [path.dirname(fresh)] }));
    expect(result).toMatchObject({ ok: true, binary: { path: fresh, version: "1.7.0", source: "knownLocation" } });
  });

  posixOnly("falls back to the login shell's PATH", async () => {
    const pi = fakePi(dir("shell-only"), "1.0.2");
    const result = await locatePi("", "1.0.0", locator({ loginShellEnv: async () => ({ PATH: path.dirname(pi) }) }));
    expect(result).toMatchObject({ ok: true, binary: { path: pi, source: "loginShell" } });
  });

  posixOnly("skips a broken candidate and remembers why", async () => {
    const broken = fakePi(dir("broken"), "env: node: No such file or directory", 127);
    const garbled = fakePi(dir("garbled"), "hello");
    const brokenOnly = await locatePi("", "1.0.0", locator({ path: [path.dirname(broken), path.dirname(garbled)] }));
    expect(brokenOnly).toMatchObject({ ok: false, failure: { reason: "notExecutable", path: broken } });
    if (!brokenOnly.ok && brokenOnly.failure.reason === "notExecutable") {
      expect(brokenOnly.failure.detail).toContain("code 127");
    }
    const garbledResult = await locatePi("", "1.0.0", locator({ path: [path.dirname(garbled)] }));
    expect(garbledResult).toMatchObject({ ok: false, failure: { reason: "notExecutable", path: garbled } });

    const good = fakePi(dir("good"), "1.0.2");
    const result = await locatePi("", "1.0.0", locator({ path: [path.dirname(broken), path.dirname(good)] }));
    expect(result).toMatchObject({ ok: true, binary: { path: good } });
  });

  posixOnly("prefers tooOld over notExecutable when nothing is usable", async () => {
    const broken = fakePi(dir("broken"), "boom", 1);
    const old = fakePi(dir("old"), "0.5.0");
    const result = await locatePi("", "1.0.0", locator({ path: [path.dirname(broken), path.dirname(old)] }));
    expect(result).toMatchObject({ ok: false, failure: { reason: "tooOld", found: { version: "0.5.0" } } });
  });

  posixOnly("lists every searched directory when nothing is found", async () => {
    const a = dir("a");
    const b = dir("b");
    const c = dir("c");
    const result = await locatePi(
      "",
      "1.0.0",
      locator({ path: [a, a], known: [b, a], loginShellEnv: async () => ({ PATH: `${c}:${b}` }) }),
    );
    expect(result).toEqual({ ok: false, failure: { reason: "notFound", searched: [a, b, c] } });
  });

  posixOnly("runs a plain .js CLI with node", async () => {
    const script = path.join(dir("lib"), "cli.js");
    fs.writeFileSync(script, "console.log('1.3.0')\n", { mode: 0o644 });
    const nodeDir = dir("nodebin");
    fs.symlinkSync(process.execPath, path.join(nodeDir, "node"));
    const env = { PATH: nodeDir };
    const resolved = await resolveCommand(script, process.platform, env);
    expect(resolved).toEqual({
      ok: true,
      command: { command: path.join(nodeDir, "node"), prefixArgs: [script] },
      scriptPath: script,
    });
    const result = await locatePi(script, "1.0.0", locator({ versionEnv: async () => env }));
    expect(result).toMatchObject({ ok: true, binary: { version: "1.3.0" } });
  });

  posixOnly("knows the usual install directories, newest nvm first", async () => {
    const home = dir("home");
    for (const version of ["v18.20.0", "v22.19.0", "v20.1.0", "not-a-version"]) {
      fs.mkdirSync(path.join(home, ".nvm", "versions", "node", version, "bin"), { recursive: true });
    }
    const dirs = await knownDirectories("darwin", home, { PI_CODING_AGENT_DIR: "/tmp/agent", PNPM_HOME: "/p" });
    expect(dirs[0]).toBe("/tmp/agent/bin");
    expect(dirs).toContain(path.join(home, ".pi", "agent", "bin"));
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(dirs).toContain("/p");
    expect(dirs).toContain(path.join(home, "Library", "pnpm"));
    const nvm = dirs.filter((d) => d.includes(".nvm"));
    expect(nvm.map((d) => path.basename(path.dirname(d)))).toEqual(["v22.19.0", "v20.1.0", "v18.20.0"]);
  });
});
