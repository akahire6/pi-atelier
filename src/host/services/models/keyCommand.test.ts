import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runKeyCommand } from "./keyCommand";

const env = { ...process.env, PIA_TEST_KEY: "from-env" };

describe.skipIf(process.platform === "win32")("runKeyCommand (the shell Pi uses for `!command` keys)", () => {
  // The commands run in the home folder by default: a throwaway one, so the real home is never their folder.
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-keycmd-")));
    vi.spyOn(os, "homedir").mockReturnValue(home);
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("returns the trimmed output of a command that succeeds", async () => {
    expect(await runKeyCommand("printf '  key-123 \\n\\n'", { env })).toEqual({ ok: true, value: "key-123" });
  });

  it("runs through the shell with the given environment, in the home folder", async () => {
    expect(await runKeyCommand('printf %s "$PIA_TEST_KEY"', { env })).toEqual({ ok: true, value: "from-env" });
    expect(await runKeyCommand("pwd -P", { env })).toEqual({ ok: true, value: home });
    const other = path.join(home, "other");
    fs.mkdirSync(other);
    expect(await runKeyCommand("pwd -P", { env, cwd: other })).toEqual({ ok: true, value: other });
  });

  it("fails on a non-zero exit, empty output, a missing program and a timeout", async () => {
    expect(await runKeyCommand("echo partial; exit 3", { env })).toEqual({ ok: false, failure: "exit", code: 3 });
    expect(await runKeyCommand("printf '  \\n'", { env })).toEqual({ ok: false, failure: "empty" });
    expect(await runKeyCommand("pia-no-such-program-xyz", { env })).toEqual({ ok: false, failure: "exit", code: 127 });
    const started = Date.now();
    expect(await runKeyCommand("sleep 5", { env, timeoutMs: 200 })).toEqual({ ok: false, failure: "timeout" });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("closes stdin, so a command that reads it does not wait", async () => {
    expect(await runKeyCommand("cat", { env, timeoutMs: 3_000 })).toEqual({ ok: false, failure: "empty" });
  });

  it("refuses output far longer than a key", async () => {
    expect(await runKeyCommand("head -c 200000 /dev/zero | tr '\\0' a", { env })).toEqual({
      ok: false,
      failure: "too-large",
    });
  });
});
