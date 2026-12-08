import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { journalPath, journalPathKey, nodeFileOps, sha256, snapshotFile } from "./files";

const posix = process.platform !== "win32";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-cp-files-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("nodeFileOps.read", () => {
  it("reads a regular file, and resolves null for a missing one", async () => {
    const file = path.join(root, "a.txt");
    fs.writeFileSync(file, "one\n");
    expect((await nodeFileOps.read(file))?.toString()).toBe("one\n");
    expect(await nodeFileOps.read(path.join(root, "missing.txt"))).toBeNull();
  });

  it("hashes a file over the limit without keeping its bytes", async () => {
    const file = path.join(root, "big.txt");
    const data = Buffer.alloc(3 * 1024 * 1024 + 5, "x");
    fs.writeFileSync(file, data);
    expect(await nodeFileOps.read(file, 1024)).toEqual({ tooLarge: true, hash: sha256(data) });
    expect(await snapshotFile(nodeFileOps, file, 1024)).toEqual({ kind: "tooLarge", hash: sha256(data) });
  });

  it("refuses a folder", async () => {
    await expect(nodeFileOps.read(root)).rejects.toThrow(/not a regular file/);
    expect((await snapshotFile(nodeFileOps, root)).kind).toBe("unreadable");
  });

  it.skipIf(!posix)("refuses a device instead of reading it without end", async () => {
    await expect(nodeFileOps.read("/dev/zero")).rejects.toThrow(/not a regular file/);
    expect((await snapshotFile(nodeFileOps, "/dev/zero")).kind).toBe("unreadable");
  });

  it.skipIf(!posix)("refuses a named pipe without waiting for a writer", async () => {
    const fifo = path.join(root, "pipe");
    execFileSync("mkfifo", [fifo]);
    expect((await snapshotFile(nodeFileOps, fifo)).kind).toBe("unreadable");
  });

  it.skipIf(!posix)("follows a link to a regular file, but not to a device", async () => {
    const file = path.join(root, "a.txt");
    fs.writeFileSync(file, "one\n");
    fs.symlinkSync(file, path.join(root, "to-file"));
    fs.symlinkSync("/dev/zero", path.join(root, "to-zero"));
    expect((await nodeFileOps.read(path.join(root, "to-file")))?.toString()).toBe("one\n");
    expect((await snapshotFile(nodeFileOps, path.join(root, "to-zero"))).kind).toBe("unreadable");
  });
});

describe("journalPathKey", () => {
  it("ignores case and Unicode normalization where the file system does", () => {
    const decomposed = `/w/cafe${String.fromCharCode(0x301)}/A.txt`;
    const composed = `/w/caf${String.fromCharCode(0xe9)}/a.txt`;
    expect(journalPathKey(decomposed, "darwin")).toBe(journalPathKey(composed, "darwin"));
    expect(journalPathKey("C:/Work/A.txt", "win32")).toBe(journalPathKey("c:/work/a.txt", "win32"));
    expect(journalPathKey("/w/A.txt", "linux")).not.toBe(journalPathKey("/w/a.txt", "linux"));
    expect(journalPathKey(journalPath("/w/A.txt"), "linux")).toBe(journalPath("/w/A.txt"));
  });
});
