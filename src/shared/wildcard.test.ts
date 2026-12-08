// The non-backtracking matcher against the regular expressions it replaces (security audit 2026-12-03, R-1, R-2):
// the same answers on every small pattern and text, and linear time on the patterns that made the old ones hang.

import { describe, expect, it } from "vitest";
import {
  expandBraces,
  foldName,
  type Matcher,
  namePatternMatcher,
  pathGlobMatcher,
  segmentGlobMatcher,
  starPatternMatcher,
} from "./wildcard";

// ---------------------------------------------------------------------------------------------
// The old compilers, kept here only as references (they backtrack).
// ---------------------------------------------------------------------------------------------

const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function oldPathGlob(glob: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === "\\" && i + 1 < glob.length) {
      re += esc(glob.charAt(i + 1));
      i += 2;
    } else if (c === "*" && glob.charAt(i + 1) === "*") {
      if (glob.charAt(i + 2) === "/") {
        re += "(?:.*/)?";
        i += 3;
      } else {
        re += ".*";
        i += 2;
      }
    } else if (c === "*") {
      re += "[^/]*";
      i += 1;
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += esc(c);
      i += 1;
    }
  }
  return new RegExp(`${re}$`);
}

function oldStar(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .split("*")
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
}

// ---------------------------------------------------------------------------------------------

/** Deterministic pseudo-random strings over an alphabet. */
function* strings(alphabet: string, maxLength: number, count: number, seed: number): Generator<string> {
  let x = seed;
  const next = () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return x;
  };
  for (let n = 0; n < count; n++) {
    const length = next() % (maxLength + 1);
    let s = "";
    for (let k = 0; k < length; k++) s += alphabet.charAt(next() % alphabet.length);
    yield s;
  }
}

const TEXTS = [...strings("ab/.", 7, 400, 7), "", "a", "a/b", "a/b/c.d", ".a", "a/.b"];

function sameAs(matcher: Matcher, reference: RegExp, pattern: string): void {
  for (const text of TEXTS) {
    const got = matcher.test(text);
    const want = reference.test(text);
    if (got !== want) expect({ pattern, text, got }).toEqual({ pattern, text, got: want });
  }
}

describe("same answers as the regular expressions they replace", () => {
  it("approval path globs (`**/`, `**`, `*`, `?`, escapes)", () => {
    for (const pattern of strings("ab/*?.\\", 6, 600, 11)) {
      sameAs(pathGlobMatcher(pattern), oldPathGlob(pattern), pattern);
    }
  });

  it("MCP tool patterns (`*` only)", () => {
    for (const pattern of strings("ab*.", 6, 400, 13)) sameAs(starPatternMatcher(pattern), oldStar(pattern), pattern);
  });

  it("name patterns: brackets, classes, escapes, leading dots", () => {
    const m = (p: string, o = {}) => namePatternMatcher(p, o);
    expect(m("*.ts")?.test("a.ts")).toBe(true);
    expect(m("*.ts")?.test("a/b.ts")).toBe(false);
    expect(m("[!a]*")?.test("bcd")).toBe(true);
    expect(m("[!a]*")?.test("abc")).toBe(false);
    expect(m("[[:digit:]]x")?.test("7x")).toBe(true);
    expect(m("k[e-f]y.pe?")?.test("key.pem")).toBe(true);
    expect(m("[]]")?.test("]")).toBe(true);
    expect(m("a[")?.test("a[")).toBe(true);
    expect(m("a\\*")?.test("a*")).toBe(true);
    expect(m("a\\*")?.test("ab")).toBe(false);
    expect(m("[[:nope:]]")).toBeUndefined();
    expect(m("*", { leadingDot: true })?.test(".env")).toBe(false);
    expect(m(".*", { leadingDot: true })?.test(".env")).toBe(true);
    expect(m("[.]env", { leadingDot: true })?.test(".env")).toBe(false);
    expect(m("KEY.PEM", { caseInsensitive: true })?.test("key.pem")).toBe(true);
    expect(m("[A-Z]x", { caseInsensitive: true })?.test("qx")).toBe(true);
  });

  it("ripgrep and VS Code globs: braces, `**` rules per dialect", () => {
    const rg = (p: string) => segmentGlobMatcher(p, "ripgrep");
    const vs = (p: string) => segmentGlobMatcher(p, "vscode");
    expect(rg("*.{pem,key}")?.test("a.key")).toBe(true);
    expect(rg("**/*.pem")?.test("x/y/a.pem")).toBe(true);
    expect(rg("**/*.pem")?.test("a.pem")).toBe(true);
    expect(rg("a**b")?.test("axxb")).toBe(true);
    expect(rg("a**b")?.test("a/b")).toBe(false); // ripgrep: `**` inside a name is `*`
    expect(vs("a**b")?.test("a/b")).toBe(true); // VS Code: anything
    expect(rg("src/**")?.test("src/a/b")).toBe(true);
    expect(vs("**/node_modules")?.test("a/node_modules")).toBe(true);
    expect(vs("{a,b}/{c,d{e,f}}")?.test("b/df")).toBe(true);
    expect(segmentGlobMatcher("{a,b}", "gitignore")?.test("a")).toBe(false); // gitignore has no braces
    expect(segmentGlobMatcher("\\#x", "gitignore")?.test("#x")).toBe(true);
  });

  it("expands braces, with a limit", () => {
    expect(expandBraces("a{b,c{d,e}}f")).toEqual(["abf", "acdf", "acef"]);
    expect(expandBraces("a{b")).toEqual(["a{b"]);
    expect(expandBraces("{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}", 100)).toBeUndefined();
  });
});

describe("no catastrophic backtracking (audit R-1, R-2)", () => {
  const timed = (f: () => boolean) => {
    const t0 = performance.now();
    const result = f();
    return { result, ms: performance.now() - t0 };
  };

  it("`**a**a…**b` from a .gitignore or files.exclude rejects a long name at once", () => {
    const pattern = `${"**a".repeat(40)}**b`;
    const name = "a".repeat(200);
    for (const dialect of ["vscode", "gitignore", "ripgrep"] as const) {
      const { result, ms } = timed(() => segmentGlobMatcher(pattern, dialect)?.test(name) ?? true);
      expect({ dialect, result, fast: ms < 200 }).toEqual({ dialect, result: false, fast: true });
    }
    const path = timed(() => pathGlobMatcher(pattern).test(`/x/${name}`));
    expect(path.result).toBe(false);
    expect(path.ms).toBeLessThan(200);
  });

  it("`a*a*…*b` tool patterns and bash name patterns too", () => {
    const pattern = `${"a*".repeat(64)}b`;
    const text = "a".repeat(500);
    const star = timed(() => starPatternMatcher(pattern).test(text));
    expect(star.result).toBe(false);
    expect(star.ms).toBeLessThan(200);
    const name = timed(() => namePatternMatcher(pattern)?.test(text) ?? true);
    expect(name.result).toBe(false);
    expect(name.ms).toBeLessThan(200);
  });
});

describe("foldName", () => {
  const ch = (...codes: number[]) => String.fromCharCode(...codes);

  it("folds what case-insensitive file systems take for ASCII (security review 2026-12-08)", () => {
    const cases: [string, string][] = [
      [`.v${ch(0x17f)}code`, ".vscode"], // long s
      [`.gitattribute${ch(0x17f)}`, ".gitattributes"],
      [`.${ch(0x212a)}ube`, ".kube"], // Kelvin sign
      [`.${ch(0x1e9e)}h`, ".ssh"], // capital sharp s
      [`.${ch(0xdf)}h`, ".ssh"], // sharp s
      [`.g${ch(0x131)}t`, ".git"], // dotless i
      [`.g${ch(0x130)}t`, ".git"], // dotted capital I
      [`.gi${ch(0x307)}t`, ".git"],
      [`.con${ch(0xfb01)}g`, ".config"], // fi ligature
      [`${ch(0xfb00)}${ch(0xfb02)}${ch(0xfb03)}${ch(0xfb04)}${ch(0xfb05)}${ch(0xfb06)}`, "ffflffifflstst"],
      [`.${ch(0xff45, 0xff4e, 0xff56)}`, ".env"], // full-width letters
      [".GIT/Config", ".git/config"],
    ];
    for (const [text, folded] of cases) expect({ text, folded: foldName(text) }).toEqual({ text, folded });
  });
});
