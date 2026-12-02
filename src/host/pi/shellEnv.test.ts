import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLoginShellEnv, createShellEnvCache, loginShellArgs, parseShellEnvOutput } from "./shellEnv";

const posixOnly = it.skipIf(process.platform === "win32");
const MARK = "__PIA_ENV_test__";

describe("parseShellEnvOutput", () => {
  it("reads the NUL-separated dump between the marks and ignores rc-file noise", () => {
    const output = [
      "Welcome to your shell!\n",
      `${MARK}\n`,
      "PATH=/opt/homebrew/bin:/usr/bin\0",
      "MULTI=line one\nline two\0",
      "EQUALS=a=b=c\0",
      "PWD=/somewhere\0SHLVL=2\0_=/usr/bin/env\0",
      `${MARK}\n`,
      "logout noise\n",
    ].join("");
    expect(parseShellEnvOutput(output, MARK)).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin",
      MULTI: "line one\nline two",
      EQUALS: "a=b=c",
    });
  });

  it("returns undefined without both marks or without entries", () => {
    expect(parseShellEnvOutput("PATH=/bin\0", MARK)).toBeUndefined();
    expect(parseShellEnvOutput(`${MARK}\nPATH=/bin\0`, MARK)).toBeUndefined();
    expect(parseShellEnvOutput(`${MARK}\n${MARK}\n`, MARK)).toBeUndefined();
  });
});

describe("loginShellArgs", () => {
  it("uses -i -l -c, except for csh-style shells", () => {
    expect(loginShellArgs("/bin/zsh", "cmd")).toEqual(["-i", "-l", "-c", "cmd"]);
    expect(loginShellArgs("/usr/local/bin/fish", "cmd")).toEqual(["-i", "-l", "-c", "cmd"]);
    expect(loginShellArgs("/bin/tcsh", "cmd")).toEqual(["-i", "-c", "cmd"]);
  });
});

describe("captureLoginShellEnv", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-shellenv-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A stand-in for the user's shell: prints a banner like a noisy rc file, then runs the command. */
  function fakeShell(body: string): string {
    const file = path.join(root, "fake-shell");
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  }

  posixOnly("captures the environment the shell exports", async () => {
    // Arguments are -i -l -c <command>; run the command with a plain sh after printing noise.
    const shell = fakeShell('echo "Last login: today"\nshift 3\nexport FROM_RC="set by rc"\nexec /bin/sh -c "$1"');
    const env = await captureLoginShellEnv({
      shell,
      platform: process.platform,
      env: { PATH: "/usr/bin:/bin", HOME: root, TRICKY: "a\nb=c" },
    });
    expect(env).toMatchObject({ PATH: "/usr/bin:/bin", HOME: root, TRICKY: "a\nb=c", FROM_RC: "set by rc" });
    expect(env?.SHLVL).toBeUndefined();
    expect(env?.VSCODE_RESOLVING_ENVIRONMENT).toBeUndefined();
  });

  posixOnly("gives up after the timeout without throwing", async () => {
    const shell = fakeShell("sleep 30");
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const started = Date.now();
    const env = await captureLoginShellEnv({ shell, platform: process.platform, env: {}, timeoutMs: 200, logger });
    expect(env).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("timed out"));
  });

  it("resolves undefined for a missing shell, a shell that prints nothing, and on Windows", async () => {
    expect(await captureLoginShellEnv({ shell: path.join(root, "nope"), platform: "linux", env: {} })).toBeUndefined();
    if (process.platform !== "win32") {
      expect(await captureLoginShellEnv({ shell: fakeShell("exit 3"), platform: "linux", env: {} })).toBeUndefined();
    }
    expect(await captureLoginShellEnv({ shell: "/bin/sh", platform: "win32", env: {} })).toBeUndefined();
  });
});

describe("createShellEnvCache", () => {
  it("loads once, reloads after invalidate, and turns a rejection into undefined", async () => {
    const load = vi.fn(async () => ({ PATH: "/x" }));
    const cache = createShellEnvCache(load);
    expect(await cache.get()).toEqual({ PATH: "/x" });
    expect(await cache.get()).toEqual({ PATH: "/x" });
    expect(load).toHaveBeenCalledTimes(1);
    cache.invalidate();
    await cache.get();
    expect(load).toHaveBeenCalledTimes(2);

    const failing = createShellEnvCache(() => Promise.reject(new Error("boom")));
    expect(await failing.get()).toBeUndefined();
  });
});
