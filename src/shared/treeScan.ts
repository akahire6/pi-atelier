// Judgements that depend on what is on disk (security audit 2026-12-03, A-6, A-7): what a shell glob expands to,
// and whether a recursive search reaches a secret file. Pure: the file system comes in as an `FsView` (node's `fs`
// in the host and in the bridge, a fake in tests). Paths are absolute, normalized, with forward slashes.
//
// Everything errs on the side of reading more than the tool would: a filter that cannot be understood filters
// nothing, an ignore file that cannot be followed ignores nothing, and a walk that grows too large is "unknown".

import { type Matcher, namePatternMatcher, segmentGlobMatcher } from "@shared/wildcard";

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

/**
 * A one-name pattern (bash globbing, `fnmatch`, gitignore names). Matched without backtracking (security audit
 * R-1: a repository's `.gitignore` line or a model's glob must not stall the extension host). Undefined when a
 * bracket expression cannot be read.
 */
export function namePattern(
  pattern: string,
  options: { leadingDot?: boolean; caseInsensitive?: boolean } = {},
): Matcher | undefined {
  return namePatternMatcher(pattern, options);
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
  /**
   * Matched against the base name (no `/` in the pattern, or only a leading `**` and `/`), or else against the whole
   * path as ripgrep names it relative to its working directory (`TreeFilter.globRoot`).
   */
  baseName: boolean;
  dirOnly: boolean;
  re: Matcher | undefined;
}

function parseRgGlob(raw: string, caseInsensitive: boolean): RgGlob {
  let glob = raw;
  const negated = glob.startsWith("!");
  if (negated) glob = glob.slice(1);
  // ripgrep drops one trailing `/` (folders only) and one leading `/` (anchored).
  const dirOnly = glob.endsWith("/") && glob.length > 1;
  if (dirOnly) glob = glob.slice(0, -1);
  const anchored = glob.startsWith("/");
  if (anchored) glob = glob.slice(1);
  let name = glob;
  while (!anchored && name.startsWith("**/")) name = name.slice(3);
  const baseName = !anchored && !name.includes("/");
  const re = segmentGlobMatcher(baseName ? name : glob, "ripgrep", { caseInsensitive });
  return { negated, baseName, dirOnly, re };
}

/**
 * How the globs judge an entry: the last glob that matches decides (`include` or `exclude`). A glob that cannot be
 * read matches every entry when it includes and none when it excludes: it never hides what the tool may read.
 * `path` is the entry as ripgrep names it for its globs (`TreeFilter.globRoot`).
 */
function rgVerdict(
  globs: readonly RgGlob[],
  path: string,
  name: string,
  isDir: boolean,
): "include" | "exclude" | undefined {
  let verdict: "include" | "exclude" | undefined;
  for (const g of globs) {
    if (g.dirOnly && !isDir) continue;
    const matches = g.re === undefined ? !g.negated : g.re.test(g.baseName ? name : path);
    if (matches) verdict = g.negated ? "exclude" : "include";
  }
  return verdict;
}

/**
 * How ripgrep names the search root `written` (as it was given to rg) when it matches a glob that holds a `/` (the
 * `ignore` crate's `Gitignore::strip`): the walk joins names below it with `/`, a leading `./` is dropped, then rg's
 * working directory `cwd` when the path starts with it as text, then one `/`. "" when the root is the working
 * directory. Undefined when it cannot be told: no `cwd`, or a root above `cwd` (entries below `cwd` would be named
 * relative to it, the others not).
 */
export function rgGlobRoot(written: string, cwd: string | undefined): string | undefined {
  if (cwd === undefined || written === "") return undefined;
  let prefix = written.endsWith("/") ? written : `${written}/`;
  if (prefix.startsWith("./")) prefix = prefix.slice(2);
  if (prefix === "") return "";
  if (prefix.startsWith(cwd)) {
    prefix = prefix.slice(cwd.length);
    if (prefix.startsWith("/")) prefix = prefix.slice(1);
  } else if (cwd.startsWith(prefix)) {
    return undefined;
  }
  return prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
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
    const re = namePattern(segment, { leadingDot: true });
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
  /** ripgrep `--glob` / `--iglob` and the built-in grep's `glob`, in the order ripgrep applies them. */
  globs?: readonly { glob: string; caseInsensitive?: boolean }[];
  /**
   * ripgrep matches a glob that holds a `/` against each path as it names it, relative to its own working directory
   * (not to the search root): this is how it names the search root (`rgGlobRoot`; "" for the working directory).
   * Undefined: not known, and such a glob makes the walk unknown.
   */
  globRoot?: string;
  /** grep `--include` (base names): only matching files are read. */
  include?: readonly string[];
  /** grep `--exclude` (base names). */
  exclude?: readonly string[];
  /**
   * An `--exclude` came before the first `--include`. GNU grep then also reads files that match neither (BSD grep
   * does not); since the grep that runs may be either, the includes then narrow nothing.
   */
  excludeBeforeInclude?: boolean;
  /** grep `--exclude-dir` (base names). */
  excludeDir?: readonly string[];
  /** The tool never reads inside a `.git` folder (`git grep`). ripgrep with `--hidden` and grep `-r` do. */
  skipsGitDir?: boolean;
}

/**
 * Signs that a git `config` holds a credential: a user name or password in an http(s) or ftp URL (a token is often
 * written as the user name), a password in any other URL, an `extraheader` (CI checkouts keep an authorization header
 * there), or a key named like a token or password. A file that cannot be read counts as holding one.
 */
export function gitConfigHoldsCredential(text: string | undefined): boolean {
  if (text === undefined) return true;
  return (
    /\b(?:https?|ftps?):\/\/[^\s/@]+@/i.test(text) ||
    /:\/\/[^\s/@:]+:[^\s/@]+@/.test(text) ||
    /^\s*[\w.-]*(?:extraheader|token|pass(?:word|wd)?|secret|api-?key)\s*=/im.test(text)
  );
}

interface IgnoreRule {
  re: Matcher;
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
    const re = namePattern(pattern);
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
    const re = namePattern(pattern);
    return re === undefined ? () => unreadable : (name: string) => re.test(name);
  });
}

/** Most entries a search walk looks at before it gives up ("unknown"). */
export const TREE_WALK_LIMIT = 20_000;

/**
 * Does a recursive search of the folder `root` read a file for which `test` is true? Follows what grep `-r`,
 * ripgrep and `git grep` do: links found inside the folder are not followed, and the filters of `filter` apply. Of a
 * `.git` folder the search enters, only `config` is judged (the object store holds nothing a search finds), and only
 * when it holds a credential (`gitConfigHoldsCredential`). Undefined when the walk grows beyond `limit` entries or a
 * folder it would enter cannot be listed.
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
  // A glob that names a path is matched as ripgrep names the path; when that is not known, nothing can be told.
  if (filter.globRoot === undefined && globs.some((g) => !g.baseName && g.re !== undefined)) return undefined;
  const whitelist = globs.some((g) => !g.negated);
  const include = compiledNames(filter.include, true);
  const exclude = compiledNames(filter.exclude, false);
  const excludeDir = compiledNames(filter.excludeDir, false);
  const startRules = filter.gitignore ? ancestorRules(root, fs) : null;

  const stack: {
    dir: string;
    rel: string;
    entries: readonly DirEntry[];
    inherited: IgnoreRule[] | null;
    gitDir?: boolean;
  }[] = [{ dir: root, rel: "", entries: rootEntries, inherited: startRules }];
  let seen = 0;
  while (stack.length > 0) {
    const { dir, rel, entries, inherited, gitDir } = stack.pop() as (typeof stack)[number];
    const rules = filter.gitignore ? rulesFor(dir, namesOf(entries), inherited, fs) : null;
    for (const entry of entries) {
      seen += 1;
      if (seen > limit) return undefined;
      if (entry.kind === "link" || entry.kind === "other") continue;
      const isDir = entry.kind === "dir";
      if (isDir && entry.name === ".git" && filter.skipsGitDir === true) continue;
      const path = joinPath(dir, entry.name);
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const globPath = filter.globRoot ? `${filter.globRoot}/${relPath}` : relPath;
      const verdict = rgVerdict(globs, globPath, entry.name, isDir);
      if (verdict === "exclude") continue;
      if (verdict === undefined) {
        if (!isDir && whitelist) continue;
        if (ignored(rules, entry.name, isDir, dir)) continue;
        if (!filter.hidden && entry.name.startsWith(".")) continue;
      }
      if (isDir) {
        if (excludeDir.some((m) => m(entry.name))) continue;
        if (entry.name === ".git") {
          const config = joinPath(path, "config");
          if (fs.kind(config) === "file") {
            const only: DirEntry[] = [{ name: "config", kind: "file" }];
            stack.push({ dir: path, rel: relPath, entries: only, inherited: rules, gitDir: true });
          }
          continue;
        }
        // A folder that cannot be listed here may still be read by the tool (a path too long for us, not for its
        // relative walk): unknown.
        const children = fs.list(path);
        if (children === undefined) return undefined;
        stack.push({ dir: path, rel: relPath, entries: children, inherited: rules });
        continue;
      }
      // Read when an include matches, or when no exclude does and the includes do not narrow (GNU and BSD grep both).
      const included = include.some((m) => m(entry.name));
      const narrowed = include.length > 0 && filter.excludeBeforeInclude !== true;
      if (!included && (narrowed || exclude.some((m) => m(entry.name)))) continue;
      if (test(path) && (gitDir !== true || gitConfigHoldsCredential(fs.readText(path)))) return true;
    }
  }
  return false;
}
