// The real-path resolvers of the host and of the bridge against the real file system: only a missing name lets the
// parent decide; anything else that stops `realpath` (a dangling link, a link loop, a path longer than PATH_MAX, a
// folder that cannot be read) is "cannot be told", and the policy then asks (security review 2026-12-08).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realPathOf as hostRealPathOf } from "../../src/host/session/realPath";
import { realPathOf as bridgeRealPathOf } from "../../src/pi-extensions/bridge/policy";

const posix = process.platform !== "win32";
let dir = "";

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-realpath-")));
});
afterEach(() => {
  // rm walks deep trees with relative paths; node's rmSync would hit PATH_MAX.
  spawnSync("/bin/sh", ["-c", 'chmod -R u+rwx "$1" 2>/dev/null; rm -rf "$1"', "sh", dir]);
});

describe.skipIf(!posix)("realPathOf fails closed (host and bridge)", () => {
  for (const [side, resolve] of [
    ["host", hostRealPathOf],
    ["bridge", bridgeRealPathOf],
  ] as const) {
    it(`${side}: a missing name resolves through its parent; a link is followed`, () => {
      fs.mkdirSync(path.join(dir, "real"));
      fs.symlinkSync(path.join(dir, "real"), path.join(dir, "lnk"));
      expect(resolve(path.join(dir, "real", "new.txt"))).toBe(path.join(dir, "real", "new.txt"));
      expect(resolve(path.join(dir, "lnk", "new", "x.txt"))).toBe(path.join(dir, "real", "new", "x.txt"));
      fs.writeFileSync(path.join(dir, "file.txt"), "x");
      expect(resolve(path.join(dir, "file.txt", "x"))).toBe(path.join(dir, "file.txt", "x"));
    });

    it(`${side}: a dangling link, a link loop and a path longer than PATH_MAX cannot be resolved`, () => {
      fs.mkdirSync(path.join(dir, "real"));
      fs.symlinkSync(path.join(dir, "missing", "target"), path.join(dir, "dangling"));
      expect(resolve(path.join(dir, "dangling"))).toBeUndefined();
      expect(resolve(path.join(dir, "dangling", "x"))).toBeUndefined();
      fs.symlinkSync(path.join(dir, "b"), path.join(dir, "a"));
      fs.symlinkSync(path.join(dir, "a"), path.join(dir, "b"));
      expect(resolve(path.join(dir, "a", "x"))).toBeUndefined();
      // Folders deeper than PATH_MAX (made with relative steps, as a checkout would), then a link at the end.
      const names = Array.from({ length: 18 }, (_, k) => String.fromCharCode(97 + k).repeat(240));
      // A child node process steps down with relative chdir calls: the shell's own `cd` (dash on Linux) refuses a
      // working directory longer than PATH_MAX.
      const script =
        'const fs = require("node:fs"); const [dir, target, ...names] = process.argv.slice(1); process.chdir(dir); ' +
        'for (const n of names) { fs.mkdirSync(n); process.chdir(n); } fs.symlinkSync(target, "lnk");';
      const made = spawnSync(process.execPath, ["-e", script, dir, path.join(dir, "real"), ...names]);
      expect(made.status).toBe(0);
      expect(resolve(path.join(dir, ...names, "lnk", "config"))).toBeUndefined();
    });

    it.skipIf(process.getuid?.() === 0)(`${side}: a folder that cannot be read cannot be resolved`, () => {
      fs.mkdirSync(path.join(dir, "locked", "inner"), { recursive: true });
      fs.chmodSync(path.join(dir, "locked"), 0o000);
      expect(resolve(path.join(dir, "locked", "inner", "x"))).toBeUndefined();
    });
  }
});
