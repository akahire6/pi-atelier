// Pure helpers that turn tool result text into structure for the display views. Every parser returns
// `undefined` (or an empty structure) when the text does not look as expected, and the card then falls back to the
// raw text: the display view is a convenience, never the only way to see a result.
//
// Formats follow Pi 1.0.2 (node_modules/@earendil-works/pi-coding-agent/dist/core/tools/*.js):
//   grep  `path:line: text` for matches, `path-line- text` for context lines, then `\n\n[notices]`
//   find  one path per line (relative to the searched directory), then `\n\n[notices]`
//   ls    one entry per line, directories end with `/`, then `\n\n[notices]`
//   read  file text, then `\n\n[Showing lines a-b of n. Use offset=… to continue.]`

import type { ResultBlock } from "@shared/protocol/viewmodel";

/** Concatenated text of the text blocks (what the model read as text). */
export function blocksText(blocks: readonly ResultBlock[]): string {
  return blocks
    .filter((block): block is Extract<ResultBlock, { t: "text" }> => block.t === "text")
    .map((block) => block.text)
    .join("\n");
}

/**
 * Splits Pi's trailing notice paragraph (`…\n\n[50 matches limit reached. …]`) from the content.
 * Returns the text unchanged when there is none.
 */
export function splitTrailingNotice(text: string): { body: string; notice?: string } {
  const match = /\n\n\[([^\n]*)\]\s*$/.exec(text);
  if (!match) return { body: text };
  return { body: text.slice(0, match.index), notice: match[1] ?? "" };
}

/** Splits a leading bracketed line (`[web content from host — untrusted; …]`) from the content. */
export function splitLeadingNotice(text: string): { body: string; notice?: string } {
  const match = /^\[([^\n]*)\]\n?/.exec(text);
  if (!match) return { body: text };
  return { body: text.slice(match[0].length), notice: match[1] ?? "" };
}

/**
 * Resolves a path printed by a search tool against the directory it searched (`args.path`), so that `open.file`
 * (which resolves relative paths against the session's cwd) opens the right file. Pi prints paths relative to the
 * searched directory; a path that already starts with that directory is taken as relative to the cwd.
 */
export function resolveAgainst(base: string | undefined, path: string): string {
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  const dir = (base ?? "").replace(/[\\/]+$/, "");
  if (dir === "" || dir === ".") return path;
  if (path === dir || path.startsWith(`${dir}/`)) return path;
  // Searching a single file prints its base name.
  if (dir.endsWith(`/${path}`)) return dir;
  return `${dir}/${path.replace(/^\.\//, "")}`;
}

// ---------------------------------------------------------------------------------------------
// grep
// ---------------------------------------------------------------------------------------------

export interface GrepLine {
  line: number;
  text: string;
  /** False for context lines (`path-12- text`). */
  match: boolean;
}

export interface GrepFile {
  path: string;
  lines: GrepLine[];
}

export interface GrepResult {
  files: GrepFile[];
  matches: number;
  notice?: string;
  /** Lines that were neither matches, context nor notices (shown verbatim). */
  other: string[];
}

const GREP_MATCH = /^(.+?):(\d+):\s?(.*)$/;

/** Parses Pi's grep output. Undefined when no line looks like a match. */
export function parseGrep(text: string): GrepResult | undefined {
  const { body, notice } = splitTrailingNotice(text);
  const rawLines = body.split("\n");
  const known = new Set<string>();
  for (const raw of rawLines) {
    const m = GREP_MATCH.exec(raw);
    if (m?.[1]) known.add(m[1]);
  }
  if (known.size === 0) return undefined;
  const byPath = new Map<string, GrepFile>();
  const files: GrepFile[] = [];
  const other: string[] = [];
  let matches = 0;
  const add = (path: string, line: GrepLine) => {
    let file = byPath.get(path);
    if (!file) {
      file = { path, lines: [] };
      byPath.set(path, file);
      files.push(file);
    }
    file.lines.push(line);
  };
  for (const raw of rawLines) {
    if (raw === "" || raw === "--") continue;
    const m = GREP_MATCH.exec(raw);
    if (m?.[1] && known.has(m[1])) {
      add(m[1], { line: Number(m[2]), text: m[3] ?? "", match: true });
      matches++;
      continue;
    }
    // Context lines: `path-12- text`. Paths can contain `-12-`, so only accept paths seen in match lines.
    let context = false;
    for (const path of known) {
      if (!raw.startsWith(`${path}-`)) continue;
      const c = /^(\d+)-\s?(.*)$/.exec(raw.slice(path.length + 1));
      if (c) {
        add(path, { line: Number(c[1]), text: c[2] ?? "", match: false });
        context = true;
        break;
      }
    }
    if (!context) other.push(raw);
  }
  return { files, matches, other, ...(notice === undefined ? {} : { notice }) };
}

// ---------------------------------------------------------------------------------------------
// find / ls
// ---------------------------------------------------------------------------------------------

export interface PathEntry {
  /** As printed. */
  name: string;
  isDir: boolean;
}

export interface PathList {
  entries: PathEntry[];
  notice?: string;
  /** Pi's message for an empty result (`No files found matching pattern`, `(empty directory)`). */
  empty?: string;
}

const EMPTY_MESSAGES = ["No files found matching pattern", "(empty directory)"];

/** Parses Pi's find and ls output: one path per line, directories with a trailing slash. */
export function parsePathList(text: string): PathList {
  const trimmed = text.trim();
  if (EMPTY_MESSAGES.includes(trimmed)) return { entries: [], empty: trimmed };
  const { body, notice } = splitTrailingNotice(text);
  const entries = body
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((name) => ({ name, isDir: name.endsWith("/") }));
  return { entries, ...(notice === undefined ? {} : { notice }) };
}

// ---------------------------------------------------------------------------------------------
// web_search
// ---------------------------------------------------------------------------------------------

export interface SearchHit {
  title: string;
  url: string;
  snippet?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Search hits from a structured `json` block (`WebSearchDetails`, src/shared/web.ts) when the host sends one. */
function hitsFromJson(blocks: readonly ResultBlock[]): SearchHit[] | undefined {
  for (const block of blocks) {
    if (block.t !== "json" || !isRecord(block.value)) continue;
    const results = block.value.results;
    if (!Array.isArray(results)) continue;
    const hits: SearchHit[] = [];
    for (const item of results) {
      if (!isRecord(item) || typeof item.url !== "string") continue;
      const title = typeof item.title === "string" && item.title !== "" ? item.title : item.url;
      const snippet = typeof item.snippet === "string" ? item.snippet : undefined;
      hits.push({ title, url: item.url, ...(snippet ? { snippet } : {}) });
    }
    if (hits.length > 0) return hits;
  }
  return undefined;
}

const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const URL_RE = /(https?:\/\/[^\s<>"')\]]+)/;

/**
 * Search hits from the text the model received: numbered items (`1. Title — https://…`, or a title line followed by
 * a URL line), with any following lines as the snippet. Undefined when no item has a URL.
 */
function hitsFromText(text: string): SearchHit[] | undefined {
  const { body } = splitLeadingNotice(text);
  const hits: SearchHit[] = [];
  let current: { title: string; url?: string; snippet: string[] } | null = null;
  const flush = () => {
    if (current?.url) {
      const snippet = current.snippet.join(" ").trim();
      hits.push({ title: current.title || current.url, url: current.url, ...(snippet ? { snippet } : {}) });
    }
  };
  for (const raw of body.split("\n")) {
    const numbered = NUMBERED.exec(raw);
    if (numbered) {
      flush();
      const rest = numbered[1] ?? "";
      const url = URL_RE.exec(rest)?.[1];
      const title = url ? rest.slice(0, rest.indexOf(url)).replace(/[\s—–:|-]+$/u, "") : rest;
      current = { title: title.trim(), snippet: [], ...(url ? { url } : {}) };
      continue;
    }
    if (!current) continue;
    const line = raw.trim();
    if (line === "") continue;
    const url = URL_RE.exec(line)?.[1];
    if (!current.url && url) current.url = url;
    else current.snippet.push(line.replace(/^(snippet|description):\s*/i, ""));
  }
  flush();
  return hits.length > 0 ? hits : undefined;
}

export function parseSearchHits(blocks: readonly ResultBlock[]): SearchHit[] | undefined {
  return hitsFromJson(blocks) ?? hitsFromText(blocksText(blocks));
}

/** Host name of a URL for display (`vitest.dev`), or the input when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------------------------
// Raw text
// ---------------------------------------------------------------------------------------------

/**
 * Makes control characters visible for the raw views (ESC → ␛, lone CR → ␍, NUL → ␀ …) so nothing in a raw result
 * is invisible. Tabs, line feeds and CRLF line breaks are kept. Copy actions use the original text.
 */
export function visibleControls(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x09) {
      out += text[i];
    } else if (code === 0x0d) {
      out += text.charCodeAt(i + 1) === 0x0a ? "" : "␍";
    } else if (code < 0x20) {
      out += String.fromCharCode(0x2400 + code);
    } else if (code === 0x7f) {
      out += "␡";
    } else {
      out += text[i];
    }
  }
  return out;
}

/** Pretty-prints JSON text with two-space indentation; undefined when it is not valid JSON. */
export function prettyJson(text: string): string | undefined {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return undefined;
  }
}

/** The plain-text form of result blocks, for copying and for the raw view of non-text blocks. */
export function blockToText(block: ResultBlock): string {
  switch (block.t) {
    case "text":
      return block.text;
    case "json":
      return JSON.stringify(block.value, null, 2) ?? "undefined";
    case "resource":
      return block.title ? `${block.title} <${block.uri}>` : block.uri;
    case "image":
      return `[image ${block.image.name ?? block.image.id} ${block.image.mime} ${block.image.bytes} bytes]`;
  }
}

/** Counts lines the way an editor does (a trailing newline does not start a new line). */
export function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}
