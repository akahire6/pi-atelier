// The `@` search's globs on the non-backtracking matcher (security audit 2026-12-03, R-1): the same answers as the
// regular expressions they replace, and no hang on `**a**a…**b` from a repository's .gitignore or files.exclude.

import { describe, expect, it } from "vitest";
import { compileExcludes, isExcluded, isIgnored, parseGitignore, vscodeGlob } from "./glob";

// ---------------------------------------------------------------------------------------------
// The old translation to regular expressions, kept here only as a reference (it backtracks).
// ---------------------------------------------------------------------------------------------

function escapeRegex(ch: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch;
}

/** Index of the `}` that closes the `{` at `open`, honoring nesting; -1 when unbalanced. */
function closingBrace(glob: string, open: number): number {
  let depth = 0;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits `a,b{c,d},e` at top-level commas. */
function splitAlternatives(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

// Translates a glob to a regular expression body (no anchors).
//   `**` any number of segments (`a/**`, `**/b`, `a/**/b`), `*` within a segment, `?` one character,
//   `[abc]` / `[!a-z]` classes, `{a,b}` alternatives (VS Code globs only), `\x` a literal (gitignore only).
function oldGlobBody(glob: string, flavor: "vscode" | "gitignore"): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        if (atSegmentStart && glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        while (glob[i] === "*") i++;
        continue;
      }
      out += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (ch === "[") {
      // `]` right after `[` (or `[!`) is a literal member of the class.
      let j = i + 1;
      if (glob[j] === "!" || glob[j] === "^") j++;
      if (glob[j] === "]") j++;
      const close = glob.indexOf("]", j);
      if (close === -1) {
        out += "\\[";
        i++;
        continue;
      }
      let body = glob.slice(i + 1, close);
      const negate = body.startsWith("!") || body.startsWith("^");
      if (negate) body = body.slice(1);
      body = body.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/]/g, "\\]");
      out += negate ? `[^/${body}]` : `[${body}]`;
      i = close + 1;
      continue;
    }
    if (ch === "{" && flavor === "vscode") {
      const close = closingBrace(glob, i);
      if (close !== -1) {
        const alternatives = splitAlternatives(glob.slice(i + 1, close)).map((alt) => oldGlobBody(alt, flavor));
        out += `(?:${alternatives.join("|")})`;
        i = close + 1;
        continue;
      }
    }
    if (ch === "\\" && flavor === "gitignore" && i + 1 < glob.length) {
      out += escapeRegex(glob[i + 1] as string);
      i += 2;
      continue;
    }
    out += escapeRegex(ch);
    i++;
  }
  return out;
}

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

const TEXTS = [...strings("ab/.", 7, 300, 5), "", "a", "a/b", "a/b/c.d"];

describe("same answers as before", () => {
  it("VS Code globs (files.exclude)", () => {
    for (const pattern of strings("ab/*?{},[]!", 7, 500, 17)) {
      const normalized = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
      let reference: RegExp;
      try {
        reference = new RegExp(`^${oldGlobBody(normalized, "vscode")}$`);
      } catch {
        continue;
      }
      const matcher = vscodeGlob(pattern);
      for (const text of TEXTS) {
        if (matcher.test(text) !== reference.test(text)) {
          expect({ pattern, text, got: matcher.test(text) }).toEqual({ pattern, text, got: reference.test(text) });
        }
      }
    }
  });

  it(".gitignore rules (anchored and not)", () => {
    for (const pattern of strings("ab/*?[]!\\", 7, 500, 23)) {
      const [rule] = parseGitignore(pattern);
      if (rule === undefined) continue;
      let line = pattern.replace(/(?<!\\)[ \t]+$/, "");
      if (line.startsWith("!")) line = line.slice(1);
      else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
      if (line.endsWith("/") && !line.endsWith("\\/")) line = line.replace(/\/+$/, "");
      const anchored = line.includes("/");
      if (line.startsWith("/")) line = line.slice(1);
      let reference: RegExp;
      try {
        const body = oldGlobBody(line, "gitignore");
        reference = new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`);
      } catch {
        continue;
      }
      for (const text of TEXTS) {
        if (rule.matcher.test(text) !== reference.test(text)) {
          expect({ pattern, text, got: rule.matcher.test(text) }).toEqual({ pattern, text, got: reference.test(text) });
        }
      }
    }
  });
});

describe("no catastrophic backtracking (audit R-1)", () => {
  it("a .gitignore line or files.exclude entry `**a**a…**b` rejects a long name at once", () => {
    const pattern = `${"**a".repeat(40)}**b`;
    const name = "a".repeat(200);
    const t0 = performance.now();
    expect(isIgnored([{ base: "", rules: parseGitignore(`${pattern}\n`) }], name, false)).toBe(false);
    expect(isExcluded(compileExcludes({ [pattern]: true }), name, new Set())).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
