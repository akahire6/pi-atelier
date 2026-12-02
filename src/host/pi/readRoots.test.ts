import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findPiPackageDir, piReadRoots } from "./readRoots";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-readroots-"));
  dirs.push(dir);
  return fs.realpathSync(dir);
}

describe("piReadRoots", () => {
  it("finds the Pi package above its CLI script and lists the agent dir's resource folders", () => {
    const root = tempDir();
    const pkg = path.join(root, "node_modules/@earendil-works/pi-coding-agent");
    fs.mkdirSync(path.join(pkg, "dist/bundle"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent" }));
    const cli = path.join(pkg, "dist/bundle/cli.js");
    fs.writeFileSync(cli, "");
    expect(findPiPackageDir(cli)).toBe(pkg);
    const roots = piReadRoots("/home/u/.pi/agent", { command: "/usr/bin/node", prefixArgs: [cli] });
    expect(roots).toContain(pkg);
    expect(roots).toContain(path.join("/home/u/.pi/agent", "skills"));
    expect(roots).not.toContain("/home/u/.pi/agent");
  });

  it("follows a symlinked binary and gives up quietly when there is no Pi package", () => {
    const root = tempDir();
    const pkg = path.join(root, "lib/node_modules/@mariozechner/pi-coding-agent");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@mariozechner/pi-coding-agent" }));
    fs.writeFileSync(path.join(pkg, "dist/cli.js"), "");
    fs.mkdirSync(path.join(root, "bin"));
    const link = path.join(root, "bin/pi");
    fs.symlinkSync(path.join(pkg, "dist/cli.js"), link);
    expect(findPiPackageDir(link)).toBe(pkg);
    expect(findPiPackageDir(path.join(root, "missing"))).toBeUndefined();
    expect(piReadRoots("/a", undefined)).toHaveLength(5);
  });
});
