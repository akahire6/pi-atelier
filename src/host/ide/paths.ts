// Paths and `@` references, shared by the mention search, the tray and the prompt expansion.
//
// A reference is `@path`, `@path#L10` or `@path#L10-L24`; a folder ends with `/` (`@src/lib/`); a path that the
// unquoted form would cut short is quoted (`@"my dir/a.ts"#L3`, `@"logo@2x.png"`). Paths inside the session's working
// directory are written relative to it with `/`; anything else is written absolute. The grammar matches the composer's
// (src/webview/composer/text.ts), so what the user types and what the host writes are read the same way.

import path from "node:path";

/** 1-based inclusive line range. */
export interface LineRange {
  start: number;
  end: number;
}

/** The path to show and send: relative to `cwd` (with `/`) when inside it, otherwise absolute. */
export function displayPath(abs: string, cwd: string): string {
  const rel = path.relative(cwd, abs);
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return abs;
  return rel.split(path.sep).join("/");
}

/** Resolves a typed or stored path against the session's working directory. */
export function resolvePath(input: string, cwd: string): string {
  return path.resolve(cwd, input);
}

/** `#L10` or `#L10-L24`. */
export function rangeSuffix(range: LineRange | undefined): string {
  if (!range) return "";
  return range.start === range.end ? `#L${range.start}` : `#L${range.start}-L${range.end}`;
}

/** Short chip form of a range: `10` or `10-24`. */
export function rangeLabel(range: LineRange): string {
  return range.start === range.end ? `${range.start}` : `${range.start}-${range.end}`;
}

/**
 * Whether a path must be quoted to be read back whole: it has a character that ends an unquoted reference (whitespace,
 * `@`, quotes, CJK punctuation such as `・` or `（`), or ends with punctuation that the reader leaves to the sentence
 * (`out(1)`, `notes.`). Same rule as the composer's `mentionText` (src/webview/composer/text.ts).
 */
export function needsQuotes(body: string): boolean {
  if (body === "" || TRAILING_PUNCTUATION.test(body)) return true;
  return Array.from(body).some((char) => !BODY.test(char));
}

/** `@path#L10-L24`, quoted when the unquoted form would not read back whole. Folders get a trailing `/`. */
export function referenceText(display: string, options: { folder?: boolean; range?: LineRange } = {}): string {
  let body = display;
  if (options.folder && !body.endsWith("/")) body += "/";
  const quoted = needsQuotes(body) ? `"${body.replace(/"/g, "")}"` : body;
  return `@${quoted}${rangeSuffix(options.range)}`;
}

const RANGE_SUFFIX = /#L(\d+)(?:-L?(\d+))?$/;

/** Splits a `#L10-L24` suffix off a path. Invalid or reversed ranges are left in the path. */
export function splitRange(input: string): { path: string; range?: LineRange } {
  const match = RANGE_SUFFIX.exec(input);
  if (!match) return { path: input };
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return { path: input };
  return { path: input.slice(0, match.index), range: { start, end } };
}

/** Characters that may not directly precede an `@` that starts a reference (`user@example.com`). */
const NOT_BEFORE = /[A-Za-z0-9._%+\-@]/;
/** Characters that end an unquoted reference (as in the composer). */
const BODY = /[^\s@＠"'`、。，．・：；！？「」『』（）［］｛｝〈〉《》【】〔〕]/u;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/;

export interface TypedReference {
  /** The path as typed, without quotes and range. */
  path: string;
  range?: LineRange;
}

/** Every `@` reference in typed text, in order. */
export function findReferences(text: string): TypedReference[] {
  const out: TypedReference[] = [];
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== "@") continue;
    if (i > 0 && NOT_BEFORE.test(chars[i - 1] ?? "")) continue;
    let body: string;
    if (chars[i + 1] === '"') {
      let close = i + 2;
      while (close < chars.length && chars[close] !== '"' && chars[close] !== "\n") close++;
      if (chars[close] !== '"' || close === i + 2) continue;
      body = chars.slice(i + 2, close).join("");
      let end = close + 1;
      const tail = chars.slice(end, end + 24).join("");
      const range = /^#L\d+(?:-L?\d+)?/.exec(tail);
      if (range) {
        body += range[0];
        end += Array.from(range[0]).length;
      }
      i = end - 1;
    } else {
      let end = i + 1;
      while (end < chars.length && BODY.test(chars[end] ?? "")) end++;
      body = chars
        .slice(i + 1, end)
        .join("")
        .replace(TRAILING_PUNCTUATION, "");
      i = end - 1;
      if (body === "") continue;
    }
    const split = splitRange(body);
    out.push(split.range ? { path: split.path, range: split.range } : { path: split.path });
  }
  return out;
}

/** Identity of a path reference, for de-duplication: the absolute path plus the range, if any. */
export function referenceKey(abs: string, range?: LineRange): string {
  const normalized = abs.length > 1 && /[\\/]$/.test(abs) ? abs.slice(0, -1) : abs;
  return range ? `${normalized}#${range.start}-${range.end}` : normalized;
}

/** Keys of every reference typed in `text`, resolved against `cwd`. */
export function typedReferenceKeys(text: string, cwd: string): Set<string> {
  const keys = new Set<string>();
  for (const ref of findReferences(text)) keys.add(referenceKey(resolvePath(ref.path, cwd), ref.range));
  return keys;
}

/** The last path segment (`auth.ts`, `lib`), for chip labels. */
export function baseName(display: string): string {
  const trimmed = display.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return at === -1 ? trimmed : trimmed.slice(at + 1);
}
