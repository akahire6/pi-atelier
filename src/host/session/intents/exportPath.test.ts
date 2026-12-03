// Security audit 2026-12-03, B-14: the path Pi's `export_html` answers with is checked before it is opened.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exportedFile } from "./conversation";

describe("exportedFile", () => {
  const cwd = path.resolve("/work/app");

  it("accepts the .html file Pi writes in the working directory, relative or absolute", () => {
    expect(exportedFile("pi-session-abc.html", cwd)).toBe(path.join(cwd, "pi-session-abc.html"));
    expect(exportedFile(path.join(cwd, "out", "x.html"), cwd)).toBe(path.join(cwd, "out", "x.html"));
  });

  it("refuses anything else: not a string, not .html, outside the folder, a network path", () => {
    for (const value of [
      undefined,
      42,
      "notes.txt",
      "../outside.html",
      "/etc/x.html",
      path.join(cwd, ".."),
      // A UNC path is one on Windows only (elsewhere a backslash is a file-name character).
      ...(process.platform === "win32" ? ["\\\\attacker.example\\share\\x.html"] : []),
      "",
    ]) {
      expect({ value, got: exportedFile(value, cwd) }).toEqual({ value, got: undefined });
    }
  });
});
