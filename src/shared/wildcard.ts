// Wildcard matching without backtracking (security audit 2026-12-03, R-1, R-2). Globs used to be compiled into
// regular expressions such as `^(?:.*/)?[^/]*a[^/]*a…b$`, which JavaScript's backtracking engine takes exponential
// time to reject (`**a**a…**b` from a repository's `.gitignore` blocked the extension host for seconds). Here a
// pattern becomes a list of tokens, and matching moves a set of positions through it one character at a time:
// time is linear in the text times the pattern, whatever the pattern.
//
// Dialect parsers turn their syntax into tokens: path globs (`**/`, `**`, `*`, `?`), name patterns (bash, fnmatch,
// gitignore names: `*`, `?`, `[…]`), ripgrep and VS Code globs (also `{a,b}`), and `*`-only tool patterns.

export type WildcardToken =
  /** One literal character. */
  | { t: "char"; c: string }
  /** `?`: one character; never `/` unless `slash`. */
  | { t: "one"; slash: boolean }
  /** `*` (no `/`) or `**` (anything, `slash`): zero or more characters. */
  | { t: "many"; slash: boolean }
  /** `[…]`: one character in (or, `negate`, not in) the ranges; never `/`. */
  | { t: "set"; ranges: readonly (readonly [string, string])[]; negate: boolean }
  /** `**` then `/`: nothing, or anything that ends with `/` (zero or more folders). */
  | { t: "dirs" };

/** Something that can be tested like a RegExp. */
export interface Matcher {
  test(text: string): boolean;
}

export interface MatchOptions {
  caseInsensitive?: boolean;
  /** Wildcards and sets do not match a leading `.`; only a literal `.` does (bash without `dotglob`). */
  leadingDot?: boolean;
}

function inRanges(c: string, ranges: readonly (readonly [string, string])[], ci: boolean): boolean {
  const test = (ch: string) => ranges.some(([lo, hi]) => ch >= lo && ch <= hi);
  return ci ? test(c.toLowerCase()) || test(c.toUpperCase()) : test(c);
}

/** A compiled token sequence: the tokens and the literal text every match must contain (a cheap first test). */
interface Compiled {
  tokens: readonly WildcardToken[];
  prefix: string;
  suffix: string;
  /** The longest run of literal characters. */
  inner: string;
}

function compile(tokens: readonly WildcardToken[], ci: boolean): Compiled {
  const runs: string[] = [];
  let run = "";
  for (const token of tokens) {
    if (token.t === "char") run += token.c;
    else {
      runs.push(run);
      run = "";
    }
  }
  runs.push(run);
  const prefix = tokens[0]?.t === "char" ? (runs[0] ?? "") : "";
  const suffix = tokens.at(-1)?.t === "char" ? (runs.at(-1) ?? "") : "";
  const inner = runs.reduce((longest, r) => (r.length > longest.length ? r : longest), "");
  const f = (text: string) => (ci ? text.toLowerCase() : text);
  return { tokens, prefix: f(prefix), suffix: f(suffix), inner: f(inner) };
}

/**
 * True when `text` matches. A set of positions in the token list moves one character at a time; only the live
 * positions are visited, so the time is O(|text| × live positions) and never exponential.
 */
function matchTokens(compiled: Compiled, text: string, options: MatchOptions): boolean {
  const { tokens } = compiled;
  const ci = options.caseInsensitive === true;
  const first = tokens[0];
  if (options.leadingDot === true && text.startsWith(".") && !(first?.t === "char" && first.c === ".")) return false;
  // Literal parts the text must contain: native string tests reject most texts before any matching.
  const folded = ci ? text.toLowerCase() : text;
  if (!folded.startsWith(compiled.prefix) || !folded.endsWith(compiled.suffix) || !folded.includes(compiled.inner)) {
    return false;
  }
  const k = tokens.length;
  // State 2i: before token i. State 2i+1: inside a `dirs` token i after consuming something.
  const size = 2 * (k + 1);
  const seen = new Uint32Array(size);
  let generation = 1;
  let current: number[] = [];
  let next: number[] = [];
  const add = (list: number[], state: number) => {
    let s = state;
    while (seen[s] !== generation) {
      seen[s] = generation;
      list.push(s);
      // Epsilon: `*`, `**` and `**/` may match nothing.
      const i = s >> 1;
      const token = (s & 1) === 0 && i < k ? tokens[i] : undefined;
      if (token === undefined || (token.t !== "many" && token.t !== "dirs")) break;
      s = 2 * (i + 1);
    }
  };
  add(current, 0);
  for (const raw of text) {
    generation += 1;
    next.length = 0;
    const c = ci ? raw.toLowerCase() : raw;
    for (const state of current) {
      const i = state >> 1;
      if (i >= k) continue;
      const token = tokens[i] as WildcardToken;
      const at = (state & 1) === 0;
      switch (token.t) {
        case "char":
          if (at && (ci ? token.c.toLowerCase() : token.c) === c) add(next, 2 * (i + 1));
          break;
        case "one":
          if (at && (token.slash || raw !== "/")) add(next, 2 * (i + 1));
          break;
        case "many":
          if (at && (token.slash || raw !== "/")) add(next, state);
          break;
        case "set":
          if (at && raw !== "/" && inRanges(raw, token.ranges, ci) !== token.negate) add(next, 2 * (i + 1));
          break;
        case "dirs":
          add(next, 2 * i + 1);
          if (raw === "/") add(next, 2 * (i + 1));
          break;
      }
    }
    if (next.length === 0) return false;
    [current, next] = [next, current];
  }
  return current.includes(2 * k);
}

/** A matcher for one or several token sequences (alternatives of `{a,b}`). */
export function tokensMatcher(
  alternatives: readonly (readonly WildcardToken[])[],
  options: MatchOptions = {},
): Matcher {
  const compiled = alternatives.map((tokens) => compile(tokens, options.caseInsensitive === true));
  return { test: (text) => compiled.some((c) => matchTokens(c, text, options)) };
}

// ---------------------------------------------------------------------------------------------
// Pieces shared by the dialects
// ---------------------------------------------------------------------------------------------

const POSIX_CLASSES: Record<string, readonly (readonly [string, string])[]> = {
  alpha: [
    ["A", "Z"],
    ["a", "z"],
  ],
  digit: [["0", "9"]],
  alnum: [
    ["0", "9"],
    ["A", "Z"],
    ["a", "z"],
  ],
  upper: [["A", "Z"]],
  lower: [["a", "z"]],
  space: [
    [" ", " "],
    ["\t", "\r"],
  ],
  blank: [
    [" ", " "],
    ["\t", "\t"],
  ],
  xdigit: [
    ["0", "9"],
    ["A", "F"],
    ["a", "f"],
  ],
  punct: [
    ["!", "/"],
    [":", "@"],
    ["[", "`"],
    ["{", "~"],
  ],
  word: [
    ["0", "9"],
    ["A", "Z"],
    ["a", "z"],
    ["_", "_"],
  ],
};

/**
 * A bracket expression at `start` (the `[`): the token and the index after `]`; "literal" when there is no closing
 * `]` (the `[` is then an ordinary character); undefined when it cannot be read (an unknown class), or when
 * `classes` is false and it holds one.
 */
export function readBracket(
  pattern: string,
  start: number,
  options: { escapes?: boolean; classes?: boolean } = {},
): { token: WildcardToken; end: number } | "literal" | undefined {
  let i = start + 1;
  let negate = false;
  if (pattern.charAt(i) === "!" || pattern.charAt(i) === "^") {
    negate = true;
    i += 1;
  }
  const ranges: (readonly [string, string])[] = [];
  let first = true;
  while (i < pattern.length) {
    let c = pattern.charAt(i);
    if (c === "]" && !first) return { token: { t: "set", ranges, negate }, end: i + 1 };
    first = false;
    if (c === "[" && pattern.charAt(i + 1) === ":") {
      const close = pattern.indexOf(":]", i + 2);
      const cls = close < 0 ? undefined : POSIX_CLASSES[pattern.slice(i + 2, close)];
      if (cls === undefined || options.classes === false) return undefined;
      ranges.push(...cls);
      i = close + 2;
      continue;
    }
    if (c === "\\" && options.escapes !== false) {
      const escaped = pattern.charAt(i + 1);
      if (escaped === "") return undefined;
      c = escaped;
      i += 1;
    }
    if (pattern.charAt(i + 1) === "-" && pattern.charAt(i + 2) !== "]" && pattern.charAt(i + 2) !== "") {
      let hi = pattern.charAt(i + 2);
      let skip = 3;
      if (hi === "\\" && options.escapes !== false) {
        hi = pattern.charAt(i + 3);
        skip = 4;
      }
      ranges.push([c, hi]);
      i += skip;
      continue;
    }
    ranges.push([c, c]);
    i += 1;
  }
  return "literal";
}

/** Index of the `}` closing the `{` at `open`, nesting honored; -1 when unbalanced. */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === "\\") i += 1;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits at top-level commas. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body.charAt(i);
    if (c === "\\") i += 1;
    else if (c === "{") depth += 1;
    else if (c === "}") depth -= 1;
    else if (c === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/** Most alternatives a brace pattern may expand to. */
export const MAX_BRACE_ALTERNATIVES = 256;

/**
 * `{a,b}` alternatives, expanded (nested braces too). Undefined past `MAX_BRACE_ALTERNATIVES`. A `{` without a
 * matching `}` is literal text.
 */
export function expandBraces(pattern: string, limit = MAX_BRACE_ALTERNATIVES): string[] | undefined {
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (c !== "{") continue;
    const close = closingBrace(pattern, i);
    if (close < 0) continue;
    const head = pattern.slice(0, i);
    const tails = expandBraces(pattern.slice(close + 1), limit);
    if (tails === undefined) return undefined;
    const out: string[] = [];
    for (const part of splitTopLevel(pattern.slice(i + 1, close))) {
      const inner = expandBraces(part, limit);
      if (inner === undefined) return undefined;
      for (const a of inner) {
        for (const b of tails) {
          out.push(`${head}${a}${b}`);
          if (out.length > limit) return undefined;
        }
      }
    }
    return out;
  }
  return [pattern];
}

// ---------------------------------------------------------------------------------------------
// Dialects
// ---------------------------------------------------------------------------------------------

/**
 * Path globs of the approval rules (`**` then `/`: zero or more folders; `**` anything, `*` and `?` within a segment, `\x`
 * a literal), matched against a whole path.
 */
export function pathGlobMatcher(glob: string, options: MatchOptions = {}): Matcher {
  const tokens: WildcardToken[] = [];
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === "\\" && i + 1 < glob.length) {
      tokens.push({ t: "char", c: glob.charAt(i + 1) });
      i += 2;
    } else if (c === "*" && glob.charAt(i + 1) === "*") {
      if (glob.charAt(i + 2) === "/") {
        tokens.push({ t: "dirs" });
        i += 3;
      } else {
        tokens.push({ t: "many", slash: true });
        i += 2;
      }
    } else if (c === "*") {
      tokens.push({ t: "many", slash: false });
      i += 1;
    } else if (c === "?") {
      tokens.push({ t: "one", slash: false });
      i += 1;
    } else {
      tokens.push({ t: "char", c });
      i += 1;
    }
  }
  return tokensMatcher([tokens], options);
}

/**
 * One name (no `/`): `*`, `?`, `[…]` with POSIX classes, `\x` escapes — bash globbing, `fnmatch`, gitignore names.
 * Undefined when a bracket expression cannot be read.
 */
export function namePatternMatcher(pattern: string, options: MatchOptions = {}): Matcher | undefined {
  const tokens: WildcardToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const c = pattern.charAt(i);
    if (c === "\\") {
      const next = pattern.charAt(i + 1);
      tokens.push({ t: "char", c: next === "" ? "\\" : next });
      i += next === "" ? 1 : 2;
    } else if (c === "*") {
      tokens.push({ t: "many", slash: false });
      i += 1;
    } else if (c === "?") {
      tokens.push({ t: "one", slash: false });
      i += 1;
    } else if (c === "[") {
      const bracket = readBracket(pattern, i);
      if (bracket === undefined) return undefined;
      if (bracket === "literal") {
        tokens.push({ t: "char", c: "[" });
        i += 1;
      } else {
        tokens.push(bracket.token);
        i = bracket.end;
      }
    } else {
      tokens.push({ t: "char", c });
      i += 1;
    }
  }
  return tokensMatcher([tokens], options);
}

/**
 * gitignore-style globs of ripgrep (`--glob`) and VS Code (`files.exclude`): `**` then `/` at a segment start, `**`
 * elsewhere (anything when it ends the pattern after `/`, else within a segment for ripgrep; anything for VS Code),
 * `*`, `?`, `[…]`, `{a,b}`, and `\x` escapes. Undefined when the pattern cannot be read.
 */
export function segmentGlobMatcher(
  glob: string,
  dialect: "ripgrep" | "vscode" | "gitignore",
  options: MatchOptions = {},
): Matcher | undefined {
  const alternatives = dialect === "gitignore" ? [glob] : expandBraces(glob);
  if (alternatives === undefined) return undefined;
  const sequences: WildcardToken[][] = [];
  for (const alternative of alternatives) {
    const tokens = segmentTokens(alternative, dialect);
    if (tokens === undefined) return undefined;
    sequences.push(tokens);
  }
  return tokensMatcher(sequences, options);
}

function segmentTokens(glob: string, dialect: "ripgrep" | "vscode" | "gitignore"): WildcardToken[] | undefined {
  const tokens: WildcardToken[] = [];
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === "\\" && dialect !== "vscode") {
      const next = glob.charAt(i + 1);
      if (next === "") return undefined;
      tokens.push({ t: "char", c: next });
      i += 2;
    } else if (c === "*" && glob.charAt(i + 1) === "*") {
      const atStart = i === 0 || glob.charAt(i - 1) === "/";
      let end = i + 2;
      while (glob.charAt(end) === "*") end += 1;
      const after = glob.charAt(end);
      if (atStart && after === "/") {
        tokens.push({ t: "dirs" });
        i = end + 1;
      } else if (dialect === "ripgrep" && !(atStart && after === "")) {
        tokens.push({ t: "many", slash: false }); // `a**b` is `a*b` in ripgrep
        i = end;
      } else {
        tokens.push({ t: "many", slash: true });
        i = end;
      }
    } else if (c === "*") {
      tokens.push({ t: "many", slash: false });
      i += 1;
    } else if (c === "?") {
      tokens.push({ t: "one", slash: false });
      i += 1;
    } else if (c === "[") {
      const bracket = readBracket(glob, i, { escapes: dialect !== "vscode", classes: dialect !== "vscode" });
      if (bracket === undefined) return undefined;
      if (bracket === "literal") {
        tokens.push({ t: "char", c: "[" });
        i += 1;
      } else {
        tokens.push(bracket.token);
        i = bracket.end;
      }
    } else {
      tokens.push({ t: "char", c });
      i += 1;
    }
  }
  return tokens;
}

const DOTTED_CAPITAL_I = String.fromCharCode(0x130);
const DOTLESS_SMALL_I = String.fromCharCode(0x131);
const COMBINING_DOT_ABOVE = String.fromCharCode(0x307);

/**
 * `text` folded at least as far as case-insensitive file systems fold names (APFS, NTFS): NFKC (ligatures such as
 * U+FB01 for `fi`, the long s U+017F, the Kelvin sign, full-width letters), full case folding (U+00DF and U+1E9E are
 * `ss`), and both Turkish i's (U+0130, U+0131) as `i`. Folding further than a file system only makes more names match
 * a protected or secret glob, never fewer (security review 2026-12-08).
 */
export function foldName(text: string): string {
  return text
    .normalize("NFKC")
    .replaceAll(DOTTED_CAPITAL_I, "i")
    .replaceAll(DOTLESS_SMALL_I, "i")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .replaceAll(`i${COMBINING_DOT_ABOVE}`, "i")
    .normalize("NFKC");
}

/** A `*`-only pattern (MCP `toolExposure` keys): `*` matches anything, everything else is literal. */
export function starPatternMatcher(pattern: string): Matcher {
  const tokens: WildcardToken[] = [...pattern].map((c) =>
    c === "*" ? { t: "many" as const, slash: true } : { t: "char" as const, c },
  );
  return tokensMatcher([tokens]);
}
