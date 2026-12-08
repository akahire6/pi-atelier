import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realPathOf } from "./realPath";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-realpath-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("realPathOf", () => {
  it("resolves the nearest existing folder and appends the names that do not exist yet", () => {
    const real = fs.realpathSync.native(dir);
    expect(realPathOf(dir)).toBe(real);
    expect(realPathOf(path.join(dir, "new", "a.ts"))).toBe(path.join(real, "new", "a.ts"));
  });

  it("keeps a path of which only the root exists as written, also without a drive letter on Windows", () => {
    // No link can redirect it; the approval policy compares it with the path as written.
    expect(realPathOf("/pia-no-such-folder/sub/a.ts")).toBe("/pia-no-such-folder/sub/a.ts");
  });
});
