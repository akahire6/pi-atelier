import { describe, expect, it } from "vitest";
import { classifyHref, fileRefOf, findFileRefs, intentFor, parseFileTarget } from "./links";

describe("classifyHref", () => {
  it("sends URLs with a scheme to open.link (the host checks the scheme)", () => {
    expect(classifyHref("https://example.com/a?b=1")).toEqual({ kind: "url", url: "https://example.com/a?b=1" });
    expect(classifyHref("mailto:dev@example.com")).toEqual({ kind: "url", url: "mailto:dev@example.com" });
    expect(classifyHref("javascript:alert(1)")).toEqual({ kind: "url", url: "javascript:alert(1)" });
  });

  it("turns paths and file: URLs into file targets with lines", () => {
    expect(classifyHref("src/a.ts:12")).toEqual({ kind: "file", path: "src/a.ts", line: 12 });
    expect(classifyHref("./SPEC.md#L10-L20")).toEqual({ kind: "file", path: "./SPEC.md", line: 10, endLine: 20 });
    expect(classifyHref("file:///home/dev/app/x.ts#L3")).toEqual({ kind: "file", path: "/home/dev/app/x.ts", line: 3 });
    expect(classifyHref("docs/My%20File.md")).toEqual({ kind: "file", path: "docs/My File.md" });
    expect(classifyHref("C:/work/a.ts:4")).toEqual({ kind: "file", path: "C:/work/a.ts", line: 4 });
  });

  it("ignores in-page anchors and empty links", () => {
    expect(classifyHref("#top")).toBeNull();
    expect(classifyHref("  ")).toBeNull();
  });
});

describe("file references", () => {
  it("parses line suffixes", () => {
    expect(parseFileTarget("a/b.ts:3-9")).toEqual({ kind: "file", path: "a/b.ts", line: 3, endLine: 9 });
    expect(parseFileTarget("a/b.ts:3:7")).toEqual({ kind: "file", path: "a/b.ts", line: 3 });
    expect(parseFileTarget("a/b.ts:9-3")).toEqual({ kind: "file", path: "a/b.ts", line: 9 });
  });

  it("recognizes whole code spans that are paths", () => {
    expect(fileRefOf("src/auth.ts")).toEqual({ kind: "file", path: "src/auth.ts" });
    expect(fileRefOf("src/auth.ts:38")).toEqual({ kind: "file", path: "src/auth.ts", line: 38 });
    expect(fileRefOf("package.json")).toEqual({ kind: "file", path: "package.json" });
    expect(fileRefOf("os.path")).toBeNull();
    expect(fileRefOf("refreshToken()")).toBeNull();
    expect(fileRefOf("await refresh()")).toBeNull();
    expect(fileRefOf("cache.set(t)")).toBeNull();
  });

  it("finds paths inside prose without catching versions, URLs or abbreviations", () => {
    const text = "Changed src/webview/App.tsx:12-20 and ./README.md, not e.g. or v1.2.3 or https://x.dev/a/b.ts.";
    const refs = findFileRefs(text).map((ref) => text.slice(ref.start, ref.end));
    expect(refs).toEqual(["src/webview/App.tsx:12-20", "./README.md"]);
    expect(findFileRefs("src/auth.tsを修正しました").map((r) => r.target.path)).toEqual(["src/auth.ts"]);
  });

  it("maps targets to intents", () => {
    expect(intentFor({ kind: "file", path: "a.ts", line: 2, endLine: 4 })).toEqual({
      kind: "open.file",
      path: "a.ts",
      line: 2,
      endLine: 4,
    });
    expect(intentFor({ kind: "url", url: "https://x.dev" })).toEqual({ kind: "open.link", url: "https://x.dev" });
  });
});
