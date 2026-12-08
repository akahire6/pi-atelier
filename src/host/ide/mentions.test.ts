import path from "node:path";
import { describe, expect, it } from "vitest";
import { fuzzyScore, normalizeQuery, rankEntries, searchMentions } from "./mentions";
import { FakeIde, selectionOf } from "./testing";
import type { IdeFileEntry } from "./types";

// A native absolute path (C:\work\app on Windows), as VS Code reports workspace files.
const ROOT = path.resolve("/work/app");
const at = (rel: string) => path.join(ROOT, rel);
const FILES = [
  "src/auth.ts",
  "src/auth.test.ts",
  "src/api.ts",
  "src/cache.ts",
  "src/session.ts",
  "src/payment/checkout.ts",
  "src/payment/refund.ts",
  "src/util/authorize.ts",
  "docs/architecture.md",
  "README.md",
  "package.json",
];

const ide = () => new FakeIde().withFiles(ROOT, FILES);
const rank = (
  query: string,
  entries: IdeFileEntry[],
  extra: { open?: string[]; recent?: string[]; limit?: number } = {},
) =>
  rankEntries({
    query: normalizeQuery(query),
    entries,
    open: extra.open ?? [],
    recent: extra.recent ?? [],
    cwd: ROOT,
    limit: extra.limit ?? 30,
  }).map((item) => item.path);

describe("fuzzy scoring", () => {
  it("requires the query as a subsequence and prefers boundaries and runs", () => {
    expect(fuzzyScore("xyz", "src/auth.ts")).toBeUndefined();
    const exact = fuzzyScore("auth", "auth.ts") ?? 0;
    const spread = fuzzyScore("auth", "a_u_t_h.ts") ?? 0;
    expect(exact).toBeGreaterThan(spread);
    expect(fuzzyScore("ss", "SessionStore") ?? 0).toBeGreaterThan(fuzzyScore("ss", "classless") ?? 0);
  });

  it("normalizes the query", () => {
    expect(normalizeQuery(' @"./Src\\Auth.ts" ')).toBe("src/auth.ts");
  });
});

describe("ranking files and folders", () => {
  it("ranks basename matches above path matches, shorter first", () => {
    const entries = ide().entries;
    expect(rank("auth", entries).slice(0, 3)).toEqual(["src/auth.ts", "src/auth.test.ts", "src/util/authorize.ts"]);
    expect(rank("payco", entries)[0]).toBe("src/payment/checkout.ts");
    expect(rank("src/pay", entries)[0]).toBe("src/payment/");
  });

  it("puts open files first, then recent ones", () => {
    const entries = ide().entries;
    const ranked = rank("auth", entries, {
      open: [at("src/util/authorize.ts")],
      recent: [at("src/auth.test.ts")],
    });
    expect(ranked.slice(0, 3)).toEqual(["src/util/authorize.ts", "src/auth.test.ts", "src/auth.ts"]);
  });

  it("with an empty query lists open, recent, then the shallowest entries", () => {
    const entries = ide().entries;
    const ranked = rank("", entries, {
      open: [at("src/cache.ts")],
      recent: [at("docs/architecture.md")],
      limit: 5,
    });
    expect(ranked).toEqual(["src/cache.ts", "docs/architecture.md", "docs/", "src/", "package.json"]);
  });

  it("offers open files the walk did not list, and folders with a trailing slash", () => {
    const ranked = rankEntries({
      query: "notes",
      entries: [{ abs: at("notes"), kind: "folder" }],
      open: ["/elsewhere/notes.md"],
      recent: [],
      cwd: ROOT,
      limit: 10,
    });
    expect(ranked).toEqual([
      { kind: "file", label: "notes.md", detail: "/elsewhere/notes.md", path: "/elsewhere/notes.md" },
      { kind: "folder", label: "notes/", detail: "notes/", path: "notes/" },
    ]);
  });

  it("respects the limit", () => {
    expect(rank("s", ide().entries, { limit: 2 })).toHaveLength(2);
    expect(rank("s", ide().entries, { limit: 0 })).toEqual([]);
  });
});

describe("searchMentions", () => {
  it("offers selection, problems and terminal first when they apply", async () => {
    const fake = ide();
    fake.selectionValue = selectionOf(at("src/auth.ts"), 38, ["a", "b", "c", "d", "e", "f", "g"]);
    fake.problems = [{ abs: at("src/api.ts"), line: 1, column: 1, severity: "error", message: "x" }];
    fake.terminalName = "zsh";
    const items = await searchMentions(fake, { cwd: ROOT, query: "" });
    expect(items.slice(0, 3)).toEqual([
      // No English label: the webview names these by kind in the user's language.
      { kind: "selection", label: "", detail: "src/auth.ts:38-44" },
      { kind: "diagnostics", label: "", detail: "(1)" },
      { kind: "terminal", label: "", detail: "zsh" },
    ]);
    expect((await searchMentions(fake, { cwd: ROOT, query: "sel" }))[0]?.kind).toBe("selection");
    expect((await searchMentions(fake, { cwd: ROOT, query: "問題" }))[0]?.kind).toBe("diagnostics");
    expect((await searchMentions(fake, { cwd: ROOT, query: "auth" })).some((i) => i.kind === "selection")).toBe(false);
  });

  it("hides special items that do not apply", async () => {
    const items = await searchMentions(ide(), { cwd: ROOT, query: "" });
    expect(items.every((item) => item.kind === "file" || item.kind === "folder")).toBe(true);
  });

  it("adds workspace symbols with their file and line range", async () => {
    const fake = ide();
    fake.symbolList = [
      { name: "refreshToken", container: "AuthService", abs: at("src/auth.ts"), start: 10, end: 24 },
      { name: "unrelated", abs: at("src/api.ts"), start: 1, end: 2 },
    ];
    const items = await searchMentions(fake, { cwd: ROOT, query: "refresh", limit: 5 });
    expect(items).toContainEqual({
      kind: "symbol",
      label: "AuthService.refreshToken",
      detail: "src/auth.ts#L10-L24",
      path: "src/auth.ts#L10-L24",
    });
    expect(fake.calls).toContain("symbols:refresh");
    // One-character queries do not ask the symbol provider.
    await searchMentions(fake, { cwd: ROOT, query: "r" });
    expect(fake.calls.filter((c) => c.startsWith("symbols:"))).toEqual(["symbols:refresh"]);
  });

  it("keeps room for symbols but never exceeds the limit", async () => {
    const fake = ide();
    fake.symbolList = Array.from({ length: 8 }, (_, i) => ({
      name: `st${i}`,
      abs: at("src/s.ts"),
      start: i + 1,
      end: i + 1,
    }));
    const items = await searchMentions(fake, { cwd: ROOT, query: "st", limit: 8 });
    expect(items).toHaveLength(8);
    // At least 3 places (a quarter of the limit) go to symbols when files would fill the list.
    expect(items.filter((i) => /^st\d$/.test(i.label))).toHaveLength(3);
    expect(items.slice(-3).every((i) => /^st\d$/.test(i.label))).toBe(true);
  });
});
