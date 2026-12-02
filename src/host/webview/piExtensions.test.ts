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

  it("fails clearly when the bridge is missing", () => {
    fs.rmSync(path.join(source, "bridge.mjs"));
    expect(() => installPiExtensions({ sourceDir: source, targetRoot: target })).toThrow(/bridge\.mjs/);
  });
});
