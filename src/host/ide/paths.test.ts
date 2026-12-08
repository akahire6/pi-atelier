import path from "node:path";
import { describe, expect, it } from "vitest";
import { displayPath, findReferences, referenceKey, referenceText, splitRange, typedReferenceKeys } from "./paths";

describe("paths and references", () => {
  it("writes paths relative to the session directory when inside it", () => {
    expect(displayPath("/work/app/src/a.ts", "/work/app")).toBe("src/a.ts");
    expect(displayPath("/work/app", "/work/app")).toBe(".");
    expect(displayPath("/work/other/a.ts", "/work/app")).toBe("/work/other/a.ts");
    expect(displayPath("/work/app/..hidden/a.ts", "/work/app")).toBe("..hidden/a.ts");
  });

  it("formats references like the composer", () => {
    expect(referenceText("src/a.ts")).toBe("@src/a.ts");
    expect(referenceText("src/a.ts", { range: { start: 3, end: 3 } })).toBe("@src/a.ts#L3");
    expect(referenceText("src/a.ts", { range: { start: 3, end: 9 } })).toBe("@src/a.ts#L3-L9");
    expect(referenceText("src/lib", { folder: true })).toBe("@src/lib/");
    expect(referenceText('my "dir"/a.ts', { range: { start: 1, end: 2 } })).toBe('@"my dir/a.ts"#L1-L2');
  });

  it("quotes every path the reader would cut short, so a written reference reads back as itself", () => {
    for (const path of ["議事録・12月.md", "img/logo@2x.png", "資料（最終版）.md", "out(1)", "notes.", "it's.md"]) {
      const text = referenceText(path, { range: { start: 2, end: 4 } });
      expect(text, path).toBe(`@"${path}"#L2-L4`);
      expect(findReferences(`see ${text}, please`), path).toEqual([{ path, range: { start: 2, end: 4 } }]);
    }
    for (const path of ["src/a.ts", "日本語/ファイル.md", "a-b_c.d.ts"]) {
      expect(referenceText(path), path).toBe(`@${path}`);
      expect(findReferences(`@${path}`), path).toEqual([{ path }]);
    }
  });

  it("splits a line range off a path", () => {
    expect(splitRange("src/a.ts#L10-L24")).toEqual({ path: "src/a.ts", range: { start: 10, end: 24 } });
    expect(splitRange("src/a.ts#L10-24")).toEqual({ path: "src/a.ts", range: { start: 10, end: 24 } });
    expect(splitRange("src/a.ts#L7")).toEqual({ path: "src/a.ts", range: { start: 7, end: 7 } });
    expect(splitRange("src/a.ts#L9-L3")).toEqual({ path: "src/a.ts#L9-L3" });
    expect(splitRange("src/a#b.ts")).toEqual({ path: "src/a#b.ts" });
  });

  it("finds typed references with the composer's grammar", () => {
    expect(
      findReferences('see @src/a.ts, then @"my dir/b.ts"#L2-L4 and mail me@example.com; この@src/c.ts を (@d.ts)'),
    ).toEqual([
      { path: "src/a.ts" },
      { path: "my dir/b.ts", range: { start: 2, end: 4 } },
      { path: "src/c.ts" },
      { path: "d.ts" },
    ]);
    expect(findReferences("@ alone, @@x and @")).toEqual([]);
  });

  it("keys typed references by absolute path and range", () => {
    const keys = typedReferenceKeys("fix @src/a.ts#L1-L3 and @./lib/", "/work/app");
    // Resolved like any typed path: on Windows the keys carry the current drive.
    expect(keys).toEqual(
      new Set([referenceKey(path.resolve("/work/app/src/a.ts"), { start: 1, end: 3 }), path.resolve("/work/app/lib")]),
    );
  });
});
