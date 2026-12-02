// Where a link in rendered Markdown goes. Links never navigate the webview (design §16): a click sends `open.link`
// (the host checks the scheme) or `open.file` (workspace paths, `src/a.ts:12`, `src/a.ts#L10-L24`).

import type { Intent } from "@shared/protocol/intents";

export interface FileTarget {
  kind: "file";
  path: string;
  line?: number;
  endLine?: number;
}

export interface UrlTarget {
  kind: "url";
  url: string;
}

export type LinkTarget = FileTarget | UrlTarget;

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const MAX_LINE = 10_000_000;

function lineNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_LINE ? n : undefined;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Splits a location suffix off a path: `a.ts:12`, `a.ts:12-20`, `a.ts:12:5`, `a.ts#L12`, `a.ts#L12-L20`. */
function withLocation(path: string, start?: string, end?: string): FileTarget {
  const line = lineNumber(start);
  const endLine = line === undefined ? undefined : lineNumber(end);
  return {
    kind: "file",
    path,
    ...(line === undefined ? {} : { line }),
    ...(endLine !== undefined && line !== undefined && endLine >= line ? { endLine } : {}),
  };
}

const HASH_LINES = /^(.*?)#L(\d+)(?:-L?(\d+))?$/;
const COLON_LINES = /^(.*?):(\d+)(?:-(\d+)|:\d+)?$/;

/** Parses a file reference with an optional location. Returns null for an empty path. */
export function parseFileTarget(value: string): FileTarget | null {
  const text = value.trim();
  if (!text) return null;
  const hash = HASH_LINES.exec(text);
  if (hash?.[1]) return withLocation(hash[1], hash[2], hash[3]);
  const colon = COLON_LINES.exec(text);
  // A Windows drive letter (`C:\…`) is not a line suffix: the path part must be longer than one character.
  if (colon?.[1] && colon[1].length > 1) return withLocation(colon[1], colon[2], colon[3]);
  return { kind: "file", path: text };
}

/** Classifies a Markdown link destination. Null for in-page anchors (`#section`), which have nowhere to go. */
export function classifyHref(href: string): LinkTarget | null {
  const value = href.trim();
  if (!value || value.startsWith("#")) return null;
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  // `C:/x` or `C:\x` is a Windows path, not a scheme.
  if (scheme && scheme.length > 1) {
    if (scheme !== "file") return { kind: "url", url: value };
    const path = safeDecode(value.replace(/^file:(\/\/[^/]*)?/i, ""));
    return parseFileTarget(path);
  }
  return parseFileTarget(safeDecode(value));
}

/** The intent a click on a link target sends. */
export function intentFor(target: LinkTarget): Intent {
  if (target.kind === "url") return { kind: "open.link", url: target.url };
  return {
    kind: "open.file",
    path: target.path,
    ...(target.line === undefined ? {} : { line: target.line }),
    ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
  };
}

/** Extensions that make a bare file name (no directory) look like a file reference. */
const KNOWN_EXTENSIONS =
  "ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|py|pyi|rs|go|java|kt|kts|rb|php|c|h|cc|cpp|hpp|cs|swift|m|mm|" +
  "css|scss|sass|less|html|htm|vue|svelte|astro|yml|yaml|toml|ini|cfg|conf|env|sh|bash|zsh|ps1|bat|sql|graphql|gql|" +
  "proto|xml|svg|txt|lock|log|csv|tsv|dart|lua|ex|exs|erl|hs|ml|scala|clj|zig|nim|r|jl|tf|nix|gradle|cmake|mk|dockerfile";

const LOCATION = String.raw`(?::(\d+)(?:-(\d+)|:\d+)?|#L(\d+)(?:-L?(\d+))?)?`;
const SEGMENT = String.raw`[\w@+-][\w.@+-]*\/`;
const NAME = String.raw`[\w@+-][\w.@+-]*\.[A-Za-z][A-Za-z0-9]{0,9}`;
/** A path with a file extension and a directory part (`src/a.ts`) or a root (`./a.ts`, `~/a.ts`, `/a.ts`). */
const DIR_PATH = String.raw`(?:(?:~|\.{1,2})?\/(?:${SEGMENT})*${NAME}|(?:${SEGMENT})+${NAME})`;
/** A bare file name with a known extension. */
const BARE_FILE = String.raw`[\w@+-][\w.@+-]*\.(?:${KNOWN_EXTENSIONS})`;

const WHOLE_REF = new RegExp(`^(${DIR_PATH}|${BARE_FILE})${LOCATION}$`);
const REF_IN_TEXT = new RegExp(String.raw`(?<![\w/.:@~\\-])(${DIR_PATH}|${BARE_FILE})${LOCATION}(?![\w/@])`, "g");

function targetOf(match: RegExpExecArray): FileTarget {
  return withLocation(match[1] ?? "", match[2] ?? match[4], match[3] ?? match[5]);
}

/** When the whole string (an inline code span) is a file reference, its target. */
export function fileRefOf(text: string): FileTarget | null {
  if (text.length > 512 || /\s/.test(text)) return null;
  const match = WHOLE_REF.exec(text);
  return match ? targetOf(match) : null;
}

export interface TextRef {
  start: number;
  end: number;
  target: FileTarget;
}

/** File references inside plain text (`see src/auth.ts:38 for details`). A trailing `.` is not part of a path. */
export function findFileRefs(text: string): TextRef[] {
  if (!text.includes(".")) return [];
  const out: TextRef[] = [];
  REF_IN_TEXT.lastIndex = 0;
  for (let match = REF_IN_TEXT.exec(text); match; match = REF_IN_TEXT.exec(text)) {
    out.push({ start: match.index, end: match.index + match[0].length, target: targetOf(match) });
  }
  return out;
}
