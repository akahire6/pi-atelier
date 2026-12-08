import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileIndex, type WalkDirent, type WalkFs, walkWorkspace } from "./files";
import { compileExcludes, isExcluded, isIgnored, parseGitignore, vscodeGlob } from "./glob";

// Absolute on every platform (C:\ws on Windows), so the walk below reaches it.
const ROOT = path.resolve("/ws");

/** A path relative to ROOT with `/` separators, as the expectations below are written. */
const relOf = (abs: string) => path.relative(ROOT, abs).split(path.sep).join("/");

/** An in-memory tree: paths ending with `/` are folders; others are files with the given text. */
function memoryFs(files: Record<string, string>, reads: string[] = []): WalkFs {
  const tree = new Map<string, Map<string, WalkDirent>>();
  const texts = new Map<string, string>();
  const ensureDir = (dir: string) => {
    if (!tree.has(dir)) tree.set(dir, new Map());
    return tree.get(dir) as Map<string, WalkDirent>;
  };
  ensureDir(ROOT);
  for (const [rel, text] of Object.entries(files)) {
    const isDir = rel.endsWith("/");
    const abs = path.join(ROOT, rel);
    if (isDir) ensureDir(abs);
    else texts.set(abs, text);
    let child = abs;
    let parent = path.dirname(abs);
    let kind: WalkDirent["kind"] = isDir ? "folder" : "file";
    while (child !== ROOT) {
      // At the file system root dirname() returns its argument: stop instead of looping forever (synchronously,
      // so no test timeout could end it).
      if (parent === child) throw new Error(`memoryFs: ${abs} is not inside ${ROOT}`);
      ensureDir(parent).set(path.basename(child), { name: path.basename(child), kind });
      kind = "folder";
      ensureDir(child === abs && !isDir ? parent : child);
      child = parent;
      parent = path.dirname(parent);
    }
  }
  return {
    async readdir(dir) {
      reads.push(dir);
      const listing = tree.get(dir);
      if (!listing) throw new Error(`ENOENT ${dir}`);
      return [...listing.values()];
    },
    async readText(file) {
      return texts.get(file);
    },
  };
}

const walk = (
  fs: WalkFs,
  options: { respectGitIgnore?: boolean; exclude?: Record<string, unknown>; max?: number } = {},
) =>
  walkWorkspace(fs, {
    roots: [ROOT],
    respectGitIgnore: options.respectGitIgnore ?? true,
    excludes: () => options.exclude,
    maxEntries: options.max ?? 1000,
    stopAt: Number.POSITIVE_INFINITY,
    now: () => 0,
  }).then((result) => ({
    complete: result.complete,
    rels: result.entries.map((e) => `${relOf(e.abs)}${e.kind === "folder" ? "/" : ""}`).sort(),
  }));

describe("globs", () => {
  it("matches VS Code globs against workspace-relative paths", () => {
    expect(vscodeGlob("**/node_modules").test("node_modules")).toBe(true);
    expect(vscodeGlob("**/node_modules").test("a/b/node_modules")).toBe(true);
    expect(vscodeGlob("build").test("build")).toBe(true);
    expect(vscodeGlob("build").test("src/build")).toBe(false);
    expect(vscodeGlob("**/*.{js,map}").test("out/a.js")).toBe(true);
    expect(vscodeGlob("**/*.{js,map}").test("out/a.ts")).toBe(false);
    expect(vscodeGlob("src/**/gen").test("src/gen")).toBe(true);
    expect(vscodeGlob("src/**/gen").test("src/x/y/gen")).toBe(true);
    expect(vscodeGlob("**/[Tt]humbs.db").test("x/thumbs.db")).toBe(true);
  });

  it("applies files.exclude with when clauses", () => {
    const rules = compileExcludes({ "**/*.js": { when: "$(basename).ts" }, "**/.DS_Store": true, "**/off": false });
    expect(isExcluded(rules, "src/a.js", new Set(["a.js", "a.ts"]))).toBe(true);
    expect(isExcluded(rules, "src/b.js", new Set(["b.js"]))).toBe(false);
    expect(isExcluded(rules, "x/.DS_Store", new Set())).toBe(true);
    expect(isExcluded(rules, "off", new Set())).toBe(false);
  });

  it("follows gitignore semantics", () => {
    const rules = parseGitignore(
      ["# comment", "*.log", "!keep.log", "/dist", "build/", "docs/**/draft.md", "\\#hash", "trailing   ", ""].join(
        "\n",
      ),
    );
    const levels = [{ base: "", rules }];
    expect(isIgnored(levels, "a.log", false)).toBe(true);
    expect(isIgnored(levels, "deep/x.log", false)).toBe(true);
    expect(isIgnored(levels, "keep.log", false)).toBe(false);
    expect(isIgnored(levels, "dist", true)).toBe(true);
    expect(isIgnored(levels, "src/dist", true)).toBe(false);
    expect(isIgnored(levels, "build", true)).toBe(true);
    expect(isIgnored(levels, "build", false)).toBe(false);
    expect(isIgnored(levels, "src/build", true)).toBe(true);
    expect(isIgnored(levels, "docs/draft.md", false)).toBe(true);
    expect(isIgnored(levels, "docs/a/b/draft.md", false)).toBe(true);
    expect(isIgnored(levels, "#hash", false)).toBe(true);
    expect(isIgnored(levels, "trailing", false)).toBe(true);
  });

  it("lets a deeper .gitignore re-include what a shallower one ignored", () => {
    const levels = [
      { base: "", rules: parseGitignore("*.gen.ts") },
      { base: "pkg", rules: parseGitignore("!keep.gen.ts\nlocal.txt") },
    ];
    expect(isIgnored(levels, "pkg/a.gen.ts", false)).toBe(true);
    expect(isIgnored(levels, "pkg/keep.gen.ts", false)).toBe(false);
    expect(isIgnored(levels, "pkg/local.txt", false)).toBe(true);
    expect(isIgnored(levels, "local.txt", false)).toBe(false);
  });
});

describe("walking the workspace", () => {
  const files = {
    ".gitignore": "node_modules/\n*.log\n/out\n",
    ".git/": "",
    "src/a.ts": "",
    "src/a.js": "",
    "src/debug.log": "",
    "src/gen/.gitignore": "*\n!.gitignore\n!keep.ts\n",
    "src/gen/keep.ts": "",
    "src/gen/drop.ts": "",
    "node_modules/x/index.js": "",
    "out/main.js": "",
    "README.md": "",
  };

  it("honors .gitignore (nested, negated) and always skips .git", async () => {
    const reads: string[] = [];
    const result = await walk(memoryFs(files, reads));
    expect(result).toEqual({
      complete: true,
      rels: [
        ".gitignore",
        "README.md",
        "src/",
        "src/a.js",
        "src/a.ts",
        "src/gen/",
        "src/gen/.gitignore",
        "src/gen/keep.ts",
      ],
    });
    // Ignored folders are never read.
    expect(reads).not.toContain(path.join(ROOT, "node_modules"));
    expect(reads).not.toContain(path.join(ROOT, ".git"));
  });

  it("lists ignored files when respectGitIgnore is off, but files.exclude still applies", async () => {
    const result = await walk(memoryFs(files), {
      respectGitIgnore: false,
      exclude: { "**/*.js": { when: "$(basename).ts" }, "**/node_modules": true },
    });
    expect(result.rels).toContain("src/debug.log");
    expect(result.rels).toContain("out/main.js");
    expect(result.rels).toContain("src/gen/drop.ts");
    expect(result.rels).not.toContain("src/a.js");
    expect(result.rels.some((r) => r.startsWith("node_modules"))).toBe(false);
  });

  it("stops at the entry limit and says it is incomplete", async () => {
    const result = await walk(memoryFs(files), { max: 3 });
    expect(result.complete).toBe(false);
    expect(result.rels).toHaveLength(3);
  });

  it("stops at the deadline", async () => {
    let now = 0;
    const fs = memoryFs(files);
    const slow: WalkFs = {
      readdir: async (dir) => {
        now += 10;
        return fs.readdir(dir);
      },
      readText: fs.readText,
    };
    const result = await walkWorkspace(slow, {
      roots: [ROOT],
      respectGitIgnore: true,
      excludes: () => undefined,
      maxEntries: 1000,
      stopAt: 15,
      now: () => now,
    });
    expect(result.complete).toBe(false);
  });
});

describe("FileIndex", () => {
  it("caches the list until invalidated", async () => {
    const reads: string[] = [];
    let files: Record<string, string> = { "a.ts": "" };
    const index = new FileIndex({
      fs: {
        readdir: (dir) => memoryFs(files, reads).readdir(dir),
        readText: (file) => memoryFs(files).readText(file),
      },
      roots: () => [ROOT],
      respectGitIgnore: () => true,
      excludes: () => undefined,
    });
    const first = await index.get(Date.now() + 1000);
    expect(first.complete).toBe(true);
    expect(first.entries.map((e) => e.abs)).toEqual([path.join(ROOT, "a.ts")]);
    const count = reads.length;
    await index.get(Date.now() + 1000);
    expect(reads.length).toBe(count);

    files = { "a.ts": "", "b.ts": "" };
    index.invalidate();
    const second = await index.get(Date.now() + 1000);
    expect(second.entries.map((e) => e.abs).sort()).toEqual([path.join(ROOT, "a.ts"), path.join(ROOT, "b.ts")]);
  });

  it("returns partial results at the deadline and finishes in the background", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fs = memoryFs({ "a.ts": "", "sub/b.ts": "" });
    const index = new FileIndex({
      fs: {
        readdir: async (dir) => {
          if (dir !== ROOT) await gate;
          return fs.readdir(dir);
        },
        readText: fs.readText,
      },
      roots: () => [ROOT],
      respectGitIgnore: () => false,
      excludes: () => undefined,
    });
    const partial = await index.get(Date.now() + 20);
    expect(partial.complete).toBe(false);
    expect(partial.entries.map((e) => path.relative(ROOT, e.abs)).sort()).toEqual(["a.ts", "sub"]);
    release();
    const full = await index.get(Date.now() + 1000);
    expect(full.complete).toBe(true);
    expect(full.entries.map((e) => path.relative(ROOT, e.abs)).sort()).toEqual([
      "a.ts",
      "sub",
      path.join("sub", "b.ts"),
    ]);
  });

  it("says a list cut by the entry limit is not complete", async () => {
    const index = new FileIndex({
      fs: memoryFs({ "a.ts": "", "b.ts": "", "c.ts": "" }),
      roots: () => [ROOT],
      respectGitIgnore: () => false,
      excludes: () => undefined,
      maxEntries: 2,
    });
    const result = await index.get(Date.now() + 1000);
    expect(result.entries).toHaveLength(2);
    expect(result.complete).toBe(false);
  });
});
