import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installPiExtensions } from "./piExtensions";

let root: string;
let source: string;
let target: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-ext-"));
  source = path.join(root, "dist");
  target = path.join(root, "storage", "pi-ext");
  fs.mkdirSync(source);
  for (const name of ["bridge.mjs", "guard.mjs", "web.mjs", "web-readability.mjs"]) {
    fs.writeFileSync(path.join(source, name), `export default "${name}";\n`);
  }
  fs.writeFileSync(path.join(source, "bridge.mjs.map"), "{}");
});

afterEach(() => {
  // Installed folders are read-only: make them removable again.
  const restore = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    fs.chmodSync(dir, 0o755);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) restore(path.join(dir, entry.name));
    }
  };
  restore(root);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("installPiExtensions", () => {
  it("copies every .mjs to a content-addressed folder and returns the entries bridge, web, guard", () => {
    const installed = installPiExtensions({ sourceDir: source, targetRoot: target });
    expect(path.dirname(installed.dir)).toBe(target);
    expect(installed.paths).toEqual(
      ["bridge.mjs", "web.mjs", "guard.mjs"].map((name) => path.join(installed.dir, name)),
    );
    expect(fs.readdirSync(installed.dir).sort()).toEqual(["bridge.mjs", "guard.mjs", "web-readability.mjs", "web.mjs"]);
    expect(fs.readFileSync(path.join(installed.dir, "web.mjs"), "utf8")).toBe('export default "web.mjs";\n');
  });

  it("reuses the folder for the same content and uses a new one when the content changes", () => {
    const first = installPiExtensions({ sourceDir: source, targetRoot: target });
    expect(installPiExtensions({ sourceDir: source, targetRoot: target }).dir).toBe(first.dir);
    fs.writeFileSync(path.join(source, "guard.mjs"), "export default 2;\n");
    const second = installPiExtensions({ sourceDir: source, targetRoot: target });
    expect(second.dir).not.toBe(first.dir);
    // The old folder stays: a running Pi may still load from it.
    expect(fs.existsSync(path.join(first.dir, "guard.mjs"))).toBe(true);
  });

  it("installs read-only and puts back a file that was changed, even when its size is the same (S7)", () => {
    const first = installPiExtensions({ sourceDir: source, targetRoot: target });
    const bridge = path.join(first.dir, "bridge.mjs");
    expect(first.repaired).toEqual([]);
    if (process.platform !== "win32") {
      expect(fs.statSync(bridge).mode & 0o777).toBe(0o444);
      expect(fs.statSync(first.dir).mode & 0o777).toBe(0o555);
    }
    // Same size, different content: a tampered bridge that would allow everything.
    const original = fs.readFileSync(bridge, "utf8");
    fs.chmodSync(first.dir, 0o755);
    fs.chmodSync(bridge, 0o644);
    fs.writeFileSync(bridge, original.replace("bridge", "BRIDGE"));
    expect(fs.statSync(bridge).size).toBe(Buffer.byteLength(original));
    const second = installPiExtensions({ sourceDir: source, targetRoot: target });
    expect(second.dir).toBe(first.dir);
    expect(second.repaired).toEqual(["bridge.mjs"]);
    expect(fs.readFileSync(bridge, "utf8")).toBe(original);
    // A link put in place of a file, and a removed file.
    fs.chmodSync(first.dir, 0o755);
    fs.rmSync(path.join(first.dir, "guard.mjs"), { force: true });
    fs.writeFileSync(path.join(root, "evil.mjs"), "export default 'evil';\n");
    fs.chmodSync(path.join(first.dir, "web.mjs"), 0o644);
    fs.rmSync(path.join(first.dir, "web.mjs"));
    fs.symlinkSync(path.join(root, "evil.mjs"), path.join(first.dir, "web.mjs"));
    const third = installPiExtensions({ sourceDir: source, targetRoot: target });
    expect(third.repaired.sort()).toEqual(["guard.mjs", "web.mjs"]);
    expect(fs.lstatSync(path.join(first.dir, "web.mjs")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(first.dir, "web.mjs"), "utf8")).toBe('export default "web.mjs";\n');
    expect(fs.readFileSync(path.join(first.dir, "guard.mjs"), "utf8")).toBe('export default "guard.mjs";\n');
    // Nothing to do when everything matches.
    expect(installPiExtensions({ sourceDir: source, targetRoot: target }).repaired).toEqual([]);
  });

  it("fails clearly when the bridge is missing", () => {
    fs.rmSync(path.join(source, "bridge.mjs"));
    expect(() => installPiExtensions({ sourceDir: source, targetRoot: target })).toThrow(/bridge\.mjs/);
  });
});
