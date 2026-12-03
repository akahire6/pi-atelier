// Judgements that depend on what is on disk (security audit 2026-12-03, A-6, A-7): what a shell glob expands to,
// and whether a recursive search reaches a secret file. Pure: the file system comes in as an `FsView` (node's `fs`
// in the host and in the bridge, a fake in tests). Paths are absolute, normalized, with forward slashes.
//
// Everything errs on the side of reading more than the tool would: a filter that cannot be understood filters
// nothing, an ignore file that cannot be followed ignores nothing, and a walk that grows too large is "unknown".

export type EntryKind = "file" | "dir" | "link" | "other";

export interface DirEntry {
  name: string;
  /** The entry itself, links not followed. */
  kind: EntryKind;
}

export interface FsView {
  /** What `absolute` is, links followed; undefined when it does not exist or cannot be reached. */
  kind(absolute: string): "file" | "dir" | "other" | undefined;
  /** The entries of a folder (links reported as `link`, not followed); undefined when it cannot be listed. */
  list(absolute: string): readonly DirEntry[] | undefined;
  /** The text of a small file (ignore files); undefined when it is missing, unreadable or large. */
  readText(absolute: string): string | undefined;
}

/** `dir` + `/` + `name`. */
export function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/** The folder that holds `absolute` (`/` and `C:/` hold themselves). */
export function parentPath(absolute: string): string {
  const trimmed = absolute.replace(/\/+$/, "");
  const at = trimmed.lastIndexOf("/");
  if (at < 0) return absolute;
  if (at === 0) return "/";
  const parent = trimmed.slice(0, at);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
}

// ---------------------------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------------------------

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\/]/g;

function escapeRegex(text: string): string {
  return text.replace(REGEX_SPECIAL, "\\$&");
}

const POSIX_CLASSES: Record<string, string> = {
  alpha: "A-Za-z",
  digit: "0-9",
  alnum: "A-Za-z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: " \\t\\n\\r\\f\\v",
  blank: " \\t",
  xdigit: "0-9A-Fa-f",
  punct: "!-\\/:-@\\[-`{-~",
  word: "A-Za-z0-9_",
};

/**
 * A bracket expression starting at `start` (the `[`): the regex class and the index after `]`; undefined when it
 * cannot be read (an unknown class). A `[` without a closing `]` is an ordinary character (`literal`).
 */
function bracket(pattern: string, start: number): { re: string; end: number } | "literal" | undefined {
  let i = start + 1;
  let negate = false;
  if (pattern.charAt(i) === "!" || pattern.charAt(i) === "^") {
    negate = true;
    i += 1;
  }
  let body = "";
  let first = true;
  while (i < pattern.length) {
    const c = pattern.charAt(i);
    if (c === "]" && !first) return { re: `[${negate ? "^" : ""}${body}]`, end: i + 1 };
    first = false;
    if (c === "[" && pattern.charAt(i + 1) === ":") {
      const close = pattern.indexOf(":]", i + 2);
      if (close < 0) return undefined;
      const cls = POSIX_CLASSES[pattern.slice(i + 2, close)];
      if (cls === undefined) return undefined;
      body += cls;
      i = close + 2;
      continue;
    }
    if (c === "\\") {
      const next = pattern.charAt(i + 1);
      if (next === "") return undefined;
      body += escapeRegex(next);
      i += 2;
      continue;
    }
    if (c === "-" && body !== "" && pattern.charAt(i + 1) !== "]") {
      body += "-";
      i += 1;
      continue;
    }
    body += c === "^" || c === "]" || c === "\\" || c === "-" ? `\\${c}` : escapeRegex(c);
    i += 1;
  }
  return "literal";
}

/**
 * Compiles a one-name pattern (`*`, `?`, `[…]`, `\` escapes) the way bash globbing and `fnmatch` read it. With
 * `leadingDot`, wildcards do not match a leading `.` (bash without `dotglob`). Undefined when it cannot be read.
 */
export function namePatternRegExp(
  pattern: string,
  options: { leadingDot?: boolean; caseInsensitive?: boolean } = {},
): RegExp | undefined {
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern.charAt(i);
    if (c === "\\") {
      const next = pattern.charAt(i + 1);
      re += escapeRegex(next === "" ? "\\" : next);
      i += next === "" ? 1 : 2;
    } else if (c === "*") {
      re += "[^/]*";
      i += 1;
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else if (c === "[") {
      const b = bracket(pattern, i);
      if (b === undefined) return undefined;
      if (b === "literal") {
        re += "\\[";
        i += 1;
      } else {
        re += b.re;
        i = b.end;
      }
    } else {
      re += escapeRegex(c);
      i += 1;
    }
  }
  const dot = options.leadingDot === true && !pattern.startsWith(".") && !pattern.startsWith("\\.") ? "(?!\\.)" : "";
  try {
    return new RegExp(`^${dot}${re}$`, options.caseInsensitive === true ? "i" : "");
  } catch {
    return undefined;
  }
}

/** True when `word` has an unescaped `*`, `?` or `[`. */
export function hasGlobCharacters(word: string): boolean {
  for (let i = 0; i < word.length; i++) {
    const c = word.charAt(i);
    if (c === "\\") i += 1;
    else if (c === "*" || c === "?" || c === "[") return true;
  }
  return false;
}

function unescapeName(segment: string): string {
  return segment.replace(/\\(.)/g, "$1");
}

/** A ripgrep glob (gitignore syntax: `**`, `*`, `?`, `[…]`, `{a,b}`, a leading `/`, a trailing `/`). */
interface RgGlob {
  negated: boolean;
  /** Matched against the base name (no `/` in the pattern) or else the path below the search root. */
  baseName: boolean;
  dirOnly: boolean;
  re: RegExp | undefined;
}

function rgGlobBody(glob: string): string | undefined {
  let re = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === "\\") {
      const next = glob.charAt(i + 1);
      if (next === "") return undefined;
      re += escapeRegex(next);
      i += 2;
    } else if (c === "*" && glob.charAt(i + 1) === "*") {
      const before = i === 0 || glob.charAt(i - 1) === "/";
      const after = glob.charAt(i + 2);
      if (before && after === "/") {
        re += "(?:.*/)?";
        i += 3;
      } else if (before && after === "") {
        re += ".*";
        i += 2;
      } else {
        re += "[^/]*"; // `a**b` is `a*b` in gitignore syntax
        i += 2;
      }
    } else if (c === "*") {
      re += "[^/]*";
      i += 1;
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else if (c === "[") {
      const b = bracket(glob, i);
      if (b === undefined) return undefined;
      if (b === "literal") {
        re += "\\[";
        i += 1;
      } else {
        re += b.re;
        i = b.end;
      }
    } else if (c === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close < 0) return undefined;
      const inner = glob.slice(i + 1, close);
      if (/[{[\\]/.test(inner)) return undefined; // nested alternatives: not followed
      const parts = inner.split(",").map((part) => rgGlobBody(part));
      if (parts.some((part) => part === undefined)) return undefined;
      re += `(?:${parts.join("|")})`;
      i = close + 1;
    } else {
      re += escapeRegex(c);
      i += 1;
    }
  }
  return re;
}

function parseRgGlob(raw: string, caseInsensitive: boolean): RgGlob {
  let glob = raw;
  const negated = glob.startsWith("!");
  if (negated) glob = glob.slice(1);
  const dirOnly = glob.endsWith("/") && glob.length > 1;
  if (dirOnly) glob = glob.replace(/\/+$/, "");
  const anchored = glob.startsWith("/");
  if (anchored) glob = glob.slice(1);
  const baseName = !anchored && !glob.includes("/");
  const body = rgGlobBody(glob);
  let re: RegExp | undefined;
  if (body !== undefined) {
    try {
      re = new RegExp(`^${body}$`, caseInsensitive ? "i" : "");
    } catch {
      re = undefined;
    }
  }
  return { negated, baseName, dirOnly, re };
}

/**
 * How the globs judge an entry: the last glob that matches decides (`include` or `exclude`). A glob that cannot be
 * read matches every entry when it includes and none when it excludes: it never hides what the tool may read.
 */
function rgVerdict(
  globs: readonly RgGlob[],
  rel: string,
  name: string,
  isDir: boolean,
): "include" | "exclude" | undefined {
  let verdict: "include" | "exclude" | undefined;
  for (const g of globs) {
    if (g.dirOnly && !isDir) continue;
    const matches = g.re === undefined ? !g.negated : g.re.test(g.baseName ? name : rel);
    if (matches) verdict = g.negated ? "exclude" : "include";
  }
  return verdict;
}

// ---------------------------------------------------------------------------------------------
// Shell globs
// ---------------------------------------------------------------------------------------------

export interface GlobLimits {
  /** Most names returned; more makes the expansion unknown. */
  matches: number;
  /** Most folders listed. */
  folders: number;
}

const GLOB_LIMITS: GlobLimits = { matches: 256, folders: 64 };

/**
 * What bash makes of a glob word (no `dotglob`, `globstar`, `nullglob`, `failglob` or `extglob`; `**` is `*`):
 * the matching paths, in the form the pattern was written (relative stays relative), or `[]` when nothing matches
 * (bash then passes the word as it is). Undefined when the pattern cannot be read or the expansion is too large.
 * `pattern` is relative to `cwd` or absolute; a leading `~/` must already be expanded.
 */
export function expandShellGlob(
  pattern: string,
  cwd: string,
  fs: FsView,
  limits: GlobLimits = GLOB_LIMITS,
): string[] | undefined {
  const absolute = pattern.startsWith("/") || /^[A-Za-z]:\//.test(pattern);
  const segments = pattern.split("/");
  // [text as written so far, absolute path]
  let found: [string, string][] = [];
  let first = 0;
  if (absolute) {
    const root = segments[0] === "" ? "/" : `${segments[0]}/`;
    found = [[root, root]];
    first = 1;
  } else {
    found = [["", cwd]];
  }
  let listed = 0;
  let globbed = false;
  for (let s = first; s < segments.length; s++) {
    const segment = segments[s] as string;
    const last = s === segments.length - 1;
    const join = (text: string, name: string) =>
      text === "" || text.endsWith("/") ? `${text}${name}` : `${text}/${name}`;
    if (segment === "" || !hasGlobCharacters(segment)) {
      const name = unescapeName(segment);
      const next: [string, string][] = [];
      for (const [text, abs] of found) {
        const path = segment === "" ? abs : joinPath(abs, name);
        // After a wildcard, a literal name must exist for the match to stand.
        if (globbed && segment !== "" && fs.kind(path) === undefined) continue;
        next.push([segment === "" ? `${text}/` : join(text, name), path]);
      }
      found = next;
      continue;
    }
    const re = namePatternRegExp(segment, { leadingDot: true });
    if (re === undefined) return undefined;
    globbed = true;
    const next: [string, string][] = [];
    for (const [text, abs] of found) {
      listed += 1;
      if (listed > limits.folders) return undefined;
      const entries = fs.list(abs);
      if (entries === undefined) continue;
      for (const entry of entries) {
        if (!re.test(entry.name)) continue;
        const path = joinPath(abs, entry.name);
        // A wildcard in the middle matches folders only (links to folders included, as bash follows them).
        if (!last && entry.kind !== "dir" && !(entry.kind === "link" && fs.kind(path) === "dir")) continue;
        next.push([join(text, entry.name), path]);
        if (next.length > limits.matches) return undefined;
      }
    }
    found = next;
  }
  if (!globbed) return undefined;
  return found.map(([text]) => text).sort();
}

// ---------------------------------------------------------------------------------------------
// Recursive searches
// ---------------------------------------------------------------------------------------------

/** What a recursive search reads below a folder. */
export interface TreeFilter {
  /** Reads hidden files and enters hidden folders (names starting with `.`). */
  hidden: boolean;
  /** Skips what `.gitignore` files ignore inside a git repository (ripgrep's default). */
  gitignore: boolean;
  /** ripgrep `--glob` / `--iglob` and the built-in grep's `glob`, in the order given. */
  globs?: readonly { glob: string; caseInsensitive?: boolean }[];
  /** grep `--include` (base names): only matching files are read. */
  include?: readonly string[];
  /** grep `--exclude` (base names). */
  exclude?: readonly string[];
  /** grep `--exclude-dir` (base names). */
  excludeDir?: readonly string[];
}

interface IgnoreRule {
  re: RegExp;
  dirOnly: boolean;
  /** Set for `/name`: only entries directly inside this folder. */
  anchoredIn?: string;
}

/**
 * The rules of one `.gitignore`, or "negation" when it re-includes something (`!name`): then ignore files are no
 * longer followed below its folder. Only rules that name an entry are kept (`name`, `/name`, `name/`, with `*`, `?`,
 * `[…]`); a rule with an inner `/`, `**` or an escape is dropped, which can only make the search read more.
 */
function parseGitignore(text: string, dir: string): IgnoreRule[] | "negation" {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("!")) return "negation";
    if (line.startsWith("#") || line.includes("\\")) continue;
    let pattern = line.replace(/ +$/, "");
    if (pattern === "") continue;
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.replace(/\/+$/, "");
    const anchored = pattern.startsWith("/");
    if (anchored) pattern = pattern.slice(1);
    if (pattern === "" || pattern.includes("/") || pattern.includes("**")) continue;
    const re = namePatternRegExp(pattern);
    if (re === undefined) continue;
    rules.push(anchored ? { re, dirOnly, anchoredIn: dir } : { re, dirOnly });
  }
  return rules;
}

const IGNORE_OVERRIDES = [".ignore", ".rgignore"];
const ANCESTOR_LIMIT = 64;

/** The folder that holds `.git` at or above `dir`, or undefined. */
function gitRootOf(dir: string, fs: FsView): string | undefined {
  let current = dir;
  for (let depth = 0; depth < ANCESTOR_LIMIT; depth++) {
    if (fs.kind(joinPath(current, ".git")) !== undefined) return current;
    const parent = parentPath(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/** The ignore rules in force in `dir` given those of its parent; null when ignore files are not followed there. */
function rulesFor(
  dir: string,
  names: ReadonlySet<string>,
  inherited: readonly IgnoreRule[] | null,
  fs: FsView,
): IgnoreRule[] | null {
  if (inherited === null) return null;
  if (IGNORE_OVERRIDES.some((name) => names.has(name))) return null;
  // A nested repository starts afresh: rules from outside it may not apply there.
  const base = names.has(".git") ? [] : [...inherited];
  if (!names.has(".gitignore")) return base;
  const text = fs.readText(joinPath(dir, ".gitignore"));
  if (text === undefined) return base;
  const parsed = parseGitignore(text, dir);
  return parsed === "negation" ? null : [...base, ...parsed];
}

function ignored(rules: readonly IgnoreRule[] | null, name: string, isDir: boolean, parent: string): boolean {
  if (rules === null) return false;
  return rules.some(
    (r) => (!r.dirOnly || isDir) && (r.anchoredIn === undefined || r.anchoredIn === parent) && r.re.test(name),
  );
}

function namesOf(entries: readonly DirEntry[]): Set<string> {
  return new Set(entries.map((e) => e.name));
}

/**
 * The rules from the repository root down to `root`'s parent (ripgrep reads the ignore files above the folder it
 * searches); null outside a git repository (ripgrep then ignores `.gitignore`) or when they are not followed.
 */
function ancestorRules(root: string, fs: FsView): IgnoreRule[] | null {
  const gitRoot = gitRootOf(root, fs);
  if (gitRoot === undefined) return null;
  const chain: string[] = [];
  for (let dir = root; dir !== gitRoot; ) {
    const parent = parentPath(dir);
    if (parent === dir || chain.length >= ANCESTOR_LIMIT) return null;
    chain.unshift(parent);
    dir = parent;
  }
  let rules: IgnoreRule[] | null = [];
  for (const dir of chain) {
    const entries = fs.list(dir);
    if (entries === undefined) return null;
    rules = rulesFor(dir, namesOf(entries), rules, fs);
    if (rules === null) return null;
  }
  return rules;
}

function compiledNames(patterns: readonly string[] | undefined, unreadable: boolean): ((name: string) => boolean)[] {
  return (patterns ?? []).map((pattern) => {
    const re = namePatternRegExp(pattern);
    return re === undefined ? () => unreadable : (name: string) => re.test(name);
  });
}

/** Most entries a search walk looks at before it gives up ("unknown"). */
export const TREE_WALK_LIMIT = 20_000;

/**
 * Does a recursive search of the folder `root` read a file for which `test` is true? Follows what grep `-r`,
 * ripgrep and `git grep` do: links found inside the folder are not followed, `.git` holds nothing to find, and the
 * filters of `filter` apply. Undefined when the walk grows beyond `limit` entries or a folder cannot be listed in a
 * way that matters (the root).
 */
export function treeReaches(
  root: string,
  filter: TreeFilter,
  fs: FsView,
  test: (absolute: string) => boolean,
  limit: number = TREE_WALK_LIMIT,
): boolean | undefined {
  const rootEntries = fs.list(root);
  if (rootEntries === undefined) return undefined;
  const globs = (filter.globs ?? []).map((g) => parseRgGlob(g.glob, g.caseInsensitive === true));
  const whitelist = globs.some((g) => !g.negated);
  const include = compiledNames(filter.include, true);
  const exclude = compiledNames(filter.exclude, false);
  const excludeDir = compiledNames(filter.excludeDir, false);
  const startRules = filter.gitignore ? ancestorRules(root, fs) : null;

  const stack: { dir: string; rel: string; entries: readonly DirEntry[]; inherited: IgnoreRule[] | null }[] = [
    { dir: root, rel: "", entries: rootEntries, inherited: startRules },
  ];
  let seen = 0;
  while (stack.length > 0) {
    const { dir, rel, entries, inherited } = stack.pop() as (typeof stack)[number];
    const rules = filter.gitignore ? rulesFor(dir, namesOf(entries), inherited, fs) : null;
    for (const entry of entries) {
      seen += 1;
      if (seen > limit) return undefined;
      if (entry.kind === "link" || entry.kind === "other") continue;
      const isDir = entry.kind === "dir";
      if (isDir && entry.name === ".git") continue;
      const path = joinPath(dir, entry.name);
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const verdict = rgVerdict(globs, relPath, entry.name, isDir);
      if (verdict === "exclude") continue;
      if (verdict === undefined) {
        if (!isDir && whitelist) continue;
        if (ignored(rules, entry.name, isDir, dir)) continue;
        if (!filter.hidden && entry.name.startsWith(".")) continue;
      }
      if (isDir) {
        if (excludeDir.some((m) => m(entry.name))) continue;
        const children = fs.list(path);
        if (children === undefined) continue;
        stack.push({ dir: path, rel: relPath, entries: children, inherited: rules });
        continue;
      }
      const included = include.some((m) => m(entry.name));
      if (include.length > 0 && !included) continue;
      if (!included && exclude.some((m) => m(entry.name))) continue;
      if (test(path)) return true;
    }
  }
  return false;
}
