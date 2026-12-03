// Glob matching for the `@` file search: VS Code globs (`files.exclude`) and `.gitignore` rules. Pure.
//
// Paths are relative, with `/` separators. A pattern that matches a folder hides everything below it (the walker
// does not descend into it), so only the entry itself has to match.

import { type Matcher, segmentGlobMatcher } from "@shared/wildcard";

/**
 * A VS Code glob (as in `files.exclude`) matched against a workspace-relative path. Matched without backtracking:
 * a regular expression took exponential time on `**a**a…**b` from a repository (security audit R-1). An
 * unreadable pattern matches nothing.
 */
export function vscodeGlob(glob: string): Matcher {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return segmentGlobMatcher(normalized, "vscode") ?? NOTHING;
}

const NOTHING: Matcher = { test: () => false };

/** One `files.exclude` entry. `whenSibling` is the `when` clause (`$(basename).ts`) of a conditional entry. */
export interface ExcludeRule {
  matcher: Matcher;
  whenSibling?: string;
}

/** Compiles a `files.exclude` object. Entries set to anything but `true` or `{ when }` are ignored. */
export function compileExcludes(setting: Record<string, unknown> | undefined): ExcludeRule[] {
  const rules: ExcludeRule[] = [];
  for (const [glob, value] of Object.entries(setting ?? {})) {
    if (glob.trim() === "") continue;
    try {
      if (value === true) rules.push({ matcher: vscodeGlob(glob) });
      else if (value && typeof value === "object" && typeof (value as { when?: unknown }).when === "string") {
        rules.push({ matcher: vscodeGlob(glob), whenSibling: (value as { when: string }).when });
      }
    } catch {
      // An invalid pattern excludes nothing.
    }
  }
  return rules;
}

/**
 * Whether `rel` is excluded. `siblings` are the names in the same folder (for `when` clauses, which hide a
 * file only when a sibling such as the `.ts` source of a `.js` file exists).
 */
export function isExcluded(rules: readonly ExcludeRule[], rel: string, siblings: ReadonlySet<string>): boolean {
  for (const rule of rules) {
    if (!rule.matcher.test(rel)) continue;
    if (rule.whenSibling === undefined) return true;
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    if (siblings.has(rule.whenSibling.replace(/\$\(basename\)/g, base))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// .gitignore
// ---------------------------------------------------------------------------------------------

export interface IgnoreRule {
  negate: boolean;
  /** The pattern ended with `/`: it matches folders only. */
  dirOnly: boolean;
  /** Matched against the path relative to the folder that holds the `.gitignore`. */
  matcher: Matcher;
}

/** Parses `.gitignore` text (gitignore(5): comments, `!`, trailing `/`, anchoring by an inner `/`, `**`). */
export function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine;
    if (line === "" || line.startsWith("#")) continue;
    // Trailing spaces are ignored unless escaped.
    line = line.replace(/(?<!\\)[ \t]+$/, "");
    if (line === "") continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/") && !line.endsWith("\\/")) {
      dirOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (line === "" || line === "/") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    // Unanchored: at any depth, `**/` in front. A pattern we cannot read is skipped.
    const matcher = segmentGlobMatcher(anchored ? line : `**/${line}`, "gitignore");
    if (matcher) rules.push({ negate, dirOnly, matcher });
  }
  return rules;
}

/** `.gitignore` rules of one folder, with that folder's path relative to the walk root (`""` for the root). */
export interface IgnoreLevel {
  base: string;
  rules: IgnoreRule[];
}

/**
 * Whether a path is ignored by the `.gitignore` files of the folders above it (outermost first). Within and
 * across levels the last matching rule wins, so a deeper file can re-include what a shallower one ignored.
 */
export function isIgnored(levels: readonly IgnoreLevel[], rel: string, isDir: boolean): boolean {
  let ignored = false;
  for (const level of levels) {
    let local: string;
    if (level.base === "") local = rel;
    else if (rel.startsWith(`${level.base}/`)) local = rel.slice(level.base.length + 1);
    else continue;
    for (const rule of level.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.matcher.test(local)) ignored = !rule.negate;
    }
  }
  return ignored;
}
