import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIncognitoFolders, OWNER_FILE, processAlive } from "./incognitoDir";

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pia-incog-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const posix = process.platform !== "win32";

describe("createIncognitoFolders", () => {
  it("makes a private folder per chat with an owner file, and deletes it on dispose", async () => {
    const folders = createIncognitoFolders({ tmpRoot: tmp, pid: 4242 });
    const a = await folders.create();
    const b = await folders.create();
    expect(a.path).not.toBe(b.path);
    expect(path.dirname(a.path)).toBe(folders.root());
    expect(JSON.parse(fs.readFileSync(path.join(a.path, OWNER_FILE), "utf8"))).toEqual({ v: 1, pid: 4242 });
    if (posix) {
      expect(fs.statSync(a.path).mode & 0o777).toBe(0o700);
      expect(fs.statSync(folders.root()).mode & 0o777).toBe(0o700);
    }
    fs.writeFileSync(path.join(a.path, "pi-bash-1.log"), "secret output");
    fs.mkdirSync(path.join(a.path, "tool-output"));
    fs.writeFileSync(path.join(a.path, "tool-output", "x.txt"), "full output");
    await a.dispose();
    await a.dispose();
    expect(fs.existsSync(a.path)).toBe(false);
    expect(fs.existsSync(b.path)).toBe(true);
  });

  it("removes what is left when the extension host stops", async () => {
    const folders = createIncognitoFolders({ tmpRoot: tmp });
    const a = await folders.create();
    const b = await folders.create();
    await b.dispose();
    folders.disposeAllSync();
    expect(fs.existsSync(a.path)).toBe(false);
  });

  it("sweeps the folders of processes that are gone, and keeps those of running ones", async () => {
    const mine = createIncognitoFolders({ tmpRoot: tmp, pid: 100, isAlive: () => true });
    const live = await mine.create();
    const otherWindow = createIncognitoFolders({ tmpRoot: tmp, pid: 200 });
    const alive = await otherWindow.create();
    const crashed = createIncognitoFolders({ tmpRoot: tmp, pid: 300 });
    const dead = await crashed.create();
    fs.writeFileSync(path.join(dead.path, "pi-bash-2.log"), "left by a crash");

    const sweeper = createIncognitoFolders({ tmpRoot: tmp, pid: 100, isAlive: (pid) => pid === 200 });
    expect(await sweeper.sweep()).toBe(1);
    expect(fs.existsSync(dead.path)).toBe(false);
    expect(fs.existsSync(alive.path)).toBe(true);
    // A folder of this very process is never swept, alive or not.
    expect(fs.existsSync(live.path)).toBe(true);
  });

  it("leaves a folder without an owner file alone for an hour, then sweeps it", async () => {
    let now = Date.now();
    const folders = createIncognitoFolders({ tmpRoot: tmp, pid: 1, isAlive: () => false, now: () => now });
    const root = folders.root();
    fs.mkdirSync(path.join(root, "c-half"), { recursive: true });
    expect(await folders.sweep()).toBe(0);
    now += 2 * 60 * 60 * 1000;
    expect(await folders.sweep()).toBe(1);
    expect(fs.existsSync(path.join(root, "c-half"))).toBe(false);
  });

  it.runIf(posix)("removes a link in the root without following it", async () => {
    const folders = createIncognitoFolders({ tmpRoot: tmp, pid: 1, isAlive: () => false });
    await folders.create();
    const target = fs.mkdtempSync(path.join(tmp, "target-"));
    fs.writeFileSync(path.join(target, "keep.txt"), "do not delete");
    fs.symlinkSync(target, path.join(folders.root(), "c-link"));
    await folders.sweep();
    expect(fs.existsSync(path.join(folders.root(), "c-link"))).toBe(false);
    expect(fs.readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("do not delete");
  });

  it.runIf(posix)("refuses a root that is a link planted by someone else", async () => {
    const elsewhere = fs.mkdtempSync(path.join(tmp, "elsewhere-"));
    const folders = createIncognitoFolders({ tmpRoot: tmp });
    fs.symlinkSync(elsewhere, folders.root());
    await expect(folders.create()).rejects.toThrow(/not a private folder/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("tells a running process from a gone one", () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(2 ** 22 + 12345)).toBe(false);
  });
});
