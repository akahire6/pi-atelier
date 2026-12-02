// Glob matching for the `@` file search: VS Code globs (`files.exclude`) and `.gitignore` rules. Pure.
//
// Paths are relative, with `/` separators. A pattern that matches a folder hides everything below it (the walker
// does not descend into it), so only the entry itself has to match.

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
export function globBody(glob: string, flavor: "vscode" | "gitignore"): string {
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
        const alternatives = splitAlternatives(glob.slice(i + 1, close)).map((alt) => globBody(alt, flavor));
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

/** A VS Code glob (as in `files.exclude`) matched against a workspace-relative path. */
export function vscodeGlob(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return new RegExp(`^${globBody(normalized, "vscode")}$`);
}

/** One `files.exclude` entry. `whenSibling` is the `when` clause (`$(basename).ts`) of a conditional entry. */
export interface ExcludeRule {
  regex: RegExp;
  whenSibling?: string;
}

/** Compiles a `files.exclude` object. Entries set to anything but `true` or `{ when }` are ignored. */
export function compileExcludes(setting: Record<string, unknown> | undefined): ExcludeRule[] {
  const rules: ExcludeRule[] = [];
  for (const [glob, value] of Object.entries(setting ?? {})) {
    if (glob.trim() === "") continue;
    try {
      if (value === true) rules.push({ regex: vscodeGlob(glob) });
      else if (value && typeof value === "object" && typeof (value as { when?: unknown }).when === "string") {
        rules.push({ regex: vscodeGlob(glob), whenSibling: (value as { when: string }).when });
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
    if (!rule.regex.test(rel)) continue;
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
  regex: RegExp;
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
    try {
      const body = globBody(line, "gitignore");
      rules.push({ negate, dirOnly, regex: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`) });
    } catch {
      // Skip a pattern we cannot translate.
    }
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
      if (rule.regex.test(local)) ignored = !rule.negate;
    }
  }
  return ignored;
}
