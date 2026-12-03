// Format-preserving edits of Pi's configuration files, as text (docs/design/services.md §1 item 6, §3.3).
//
// Public API (pure; no file I/O — see ./apply.ts for reading, locking, writing and backups)
//   sha256(text)                               hex digest; `ConfigProposal.baseHash`
//   parseConfigText(text, format)              → { ok: true, value } | { ok: false, error }   (Pi's own syntax)
//   detectFormatting(text)                     → indentation, EOL, final newline, BOM of an existing file
//   applyJsonEdits(text, edits, format)        → new text; throws ConfigEditError
//   buildProposal(input)                       → ConfigProposal
//
// What Pi accepts: `models.json` ("jsonc") is `JSON.parse(stripJsonComments(stripBom(text)))`, where the
// stripper removes `//` line comments and trailing commas only (dist/utils/json.js). Block comments are NOT
// accepted, so a file containing one is refused, and we never write one. `settings.json` and `mcp.json`
// ("json") are strict JSON.
//
// Edits are minimal: a new property or array element is appended to its container with the file's own
// indentation and line endings, and a removed property or element takes only its own text (and its separator)
// with it, without touching any other line (jsonc-parser's `modify` would reformat neighbouring lines and move
// their comments); replacements, and removals in layouts we do not recognize, go through jsonc-parser `modify`.
// Comments, key order and formatting elsewhere survive. Every result is re-parsed with Pi's rules and compared
// with the expected value before it is returned. A UTF-8 BOM is accepted when reading and never written.

import { createHash, randomUUID } from "node:crypto";
import { hasUnsafeKey, isUnsafeKey, ownValue, setOwn } from "@shared/objectKeys";
import type {
  ConfigFileFormat,
  ConfigProposal,
  ConfigTarget,
  ProposalFollowUp,
  ProposalKind,
  ProposalSummaryItem,
} from "@shared/proposals";
import {
  applyEdits,
  createScanner,
  type JSONPath,
  modify,
  type Node,
  type ParseError,
  parse,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";

export type { JSONPath } from "jsonc-parser";

const BOM = "\uFEFF";

// jsonc-parser's `SyntaxKind` is a const enum, which `verbatimModuleSyntax` cannot import.
const BLOCK_COMMENT_TOKEN = 13; // SyntaxKind.BlockCommentTrivia
const EOF_TOKEN = 17; // SyntaxKind.EOF

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------------------------------------
// Parsing with Pi's rules
// ---------------------------------------------------------------------------------------------------------

export type ConfigParseErrorCode =
  /** `/* … *\/` in a file Pi reads with its `//`-only stripper. */
  | "block-comment"
  /** Comments or trailing commas in a strict JSON file. */
  | "comments-not-allowed"
  | "syntax"
  /** The top level is not an object. */
  | "not-object";

export interface ConfigParseError {
  code: ConfigParseErrorCode;
  /** English detail for logs. */
  message: string;
  /** 1-based line of the problem, when known. */
  line?: number;
}

export type ParseResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: ConfigParseError };

/** Pi's `stripJsonComments` (dist/utils/json.js), byte for byte. */
export function stripJsonCommentsLikePi(input: string): string {
  return input
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail: string | undefined) => tail ?? (m[0] === '"' ? m : ""));
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Offset of the first block comment, or -1. */
function findBlockComment(text: string): number {
  const scanner = createScanner(text, false);
  for (let kind: number = scanner.scan(); kind !== EOF_TOKEN; kind = scanner.scan()) {
    if (kind === BLOCK_COMMENT_TOKEN) return scanner.getTokenOffset();
  }
  return -1;
}

/** Reads a configuration file's text the way Pi does. An empty text is an empty object (a new file). */
export function parseConfigText(text: string, format: ConfigFileFormat): ParseResult {
  const body = stripBom(text);
  if (body.trim() === "") return { ok: true, value: {} };

  if (format === "jsonc") {
    const block = findBlockComment(body);
    if (block >= 0) {
      return {
        ok: false,
        error: {
          code: "block-comment",
          message: "Block comments (/* */) are not supported by Pi in models.json",
          line: lineAt(body, block),
        },
      };
    }
  }

  // Our editor's view of the file must agree with Pi's.
  const errors: ParseError[] = [];
  parse(body, errors, { allowTrailingComma: format === "jsonc", disallowComments: format === "json" });
  const first = errors[0];
  if (first) {
    const name = printParseErrorCode(first.error);
    const code: ConfigParseErrorCode = format === "json" && /comment/i.test(name) ? "comments-not-allowed" : "syntax";
    const line = lineAt(body, first.offset);
    return { ok: false, error: { code, message: `${name} at line ${line}`, line } };
  }

  let value: unknown;
  try {
    value = JSON.parse(format === "jsonc" ? stripJsonCommentsLikePi(body) : body);
  } catch (error) {
    return { ok: false, error: { code: "syntax", message: error instanceof Error ? error.message : String(error) } };
  }
  if (!isPlainObject(value))
    return { ok: false, error: { code: "not-object", message: "The top level is not an object" } };
  return { ok: true, value };
}

// ---------------------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------------------

export interface TextFormatting {
  /** Indentation unit, e.g. `"  "` or `"\t"`. */
  indent: string;
  insertSpaces: boolean;
  tabSize: number;
  eol: "\n" | "\r\n";
  finalNewline: boolean;
  bom: boolean;
}

export const DEFAULT_FORMATTING: Readonly<TextFormatting> = Object.freeze({
  indent: "  ",
  insertSpaces: true,
  tabSize: 2,
  eol: "\n",
  finalNewline: true,
  bom: false,
});

/** Indentation, line endings, final newline and BOM of an existing text; defaults for an empty one. */
export function detectFormatting(text: string): TextFormatting {
  const bom = text.startsWith(BOM);
  const body = stripBom(text);
  if (body.trim() === "") return { ...DEFAULT_FORMATTING };
  const firstLf = body.indexOf("\n");
  const eol: "\n" | "\r\n" = firstLf > 0 && body[firstLf - 1] === "\r" ? "\r\n" : "\n";
  const finalNewline = body.endsWith("\n");

  let tabs = 0;
  let minSpaces = Number.POSITIVE_INFINITY;
  for (const line of body.split(/\r?\n/)) {
    const match = /^([ \t]+)\S/.exec(line);
    if (!match) continue;
    const lead = match[1] as string;
    if (lead.startsWith("\t")) tabs++;
    else minSpaces = Math.min(minSpaces, lead.length);
  }
  if (tabs > 0 && !Number.isFinite(minSpaces)) {
    return { indent: "\t", insertSpaces: false, tabSize: 1, eol, finalNewline, bom };
  }
  const size = Number.isFinite(minSpaces) ? Math.min(Math.max(minSpaces, 1), 8) : 2;
  return { indent: " ".repeat(size), insertSpaces: true, tabSize: size, eol, finalNewline, bom };
}

// ---------------------------------------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------------------------------------

/** Set `value` at `path`, or remove what is there when `value` is undefined. `-1` appends to an array. */
export interface JsonEdit {
  path: JSONPath;
  value: unknown;
}

export type ConfigEditErrorCode = "parse-error" | "invalid-path" | "verification-failed";

export class ConfigEditError extends Error {
  constructor(
    readonly code: ConfigEditErrorCode,
    message: string,
    readonly parseError?: ConfigParseError,
  ) {
    super(message);
    this.name = "ConfigEditError";
  }
}

/** Value node of the last property named `key` (JSON.parse keeps the last duplicate). */
function propertyValue(node: Node, key: string): Node | undefined {
  let found: Node | undefined;
  for (const property of node.children ?? []) {
    if (property.type === "property" && property.children?.[0]?.value === key) found = property.children[1];
  }
  return found;
}

/** Deepest existing node along `path`, and how many segments it consumed. */
function descend(root: Node, path: JSONPath): { node: Node; depth: number } {
  let node = root;
  let depth = 0;
  for (const segment of path) {
    let next: Node | undefined;
    if (typeof segment === "string" && node.type === "object") next = propertyValue(node, segment);
    else if (typeof segment === "number" && node.type === "array" && segment >= 0) next = node.children?.[segment];
    if (!next) break;
    node = next;
    depth++;
  }
  return { node, depth };
}

/** Indentation (leading whitespace) of the line containing `offset`. */
function lineIndent(text: string, offset: number): { indent: string; startsLine: boolean } {
  let start = offset;
  while (start > 0 && text[start - 1] !== "\n") start--;
  const lead = /^[ \t]*/.exec(text.slice(start, offset))?.[0] ?? "";
  return { indent: lead, startsLine: start + lead.length === offset };
}

/** Pretty-prints a value whose first line starts at the cursor and whose other lines start with `indent`. */
function render(value: unknown, fmt: TextFormatting, indent: string): string {
  return (JSON.stringify(value, null, fmt.indent) ?? "null").split("\n").join(fmt.eol + indent);
}

/** Wraps `value` in objects for the missing path segments (`["a", "b"], v` → `{ a: { b: v } }`). */
function nest(segments: JSONPath, value: unknown): unknown {
  let result = value;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i];
    if (typeof segment !== "string") return undefined;
    result = { [segment]: result };
  }
  return result;
}

/**
 * Appends a property or element to an existing, non-empty container whose last child ends its line
 * (optionally followed by a comma and a `//` comment). Returns undefined when that shape does not hold, so
 * the caller falls back to jsonc-parser.
 */
function appendToContainer(
  text: string,
  container: Node,
  key: string | undefined,
  value: unknown,
  fmt: TextFormatting,
): string | undefined {
  const children = container.children ?? [];
  const last = children[children.length - 1];
  if (!last) return undefined;
  const lastEnd = last.offset + last.length;
  // After the last child: spaces, an optional comma, spaces, an optional line comment, then a line break.
  const tail = /^[ \t]*(,?)[ \t]*(\/\/[^\r\n]*)?(\r?\n)/.exec(text.slice(lastEnd));
  if (!tail) return undefined;
  const hadComma = tail[1] === ",";
  const { indent, startsLine } = lineIndent(text, last.offset);
  if (!startsLine) return undefined;
  const item = key === undefined ? render(value, fmt, indent) : `${JSON.stringify(key)}: ${render(value, fmt, indent)}`;
  const lineEnd = lastEnd + tail[0].length;
  // Keep the file's trailing-comma style: a trailing comma moves to the new last child.
  const insertion = `${indent}${item}${hadComma ? "," : ""}${fmt.eol}`;
  const withComma = hadComma ? text : `${text.slice(0, lastEnd)},${text.slice(lastEnd)}`;
  const at = hadComma ? lineEnd : lineEnd + 1;
  return withComma.slice(0, at) + insertion + withComma.slice(at);
}

/** Only spaces, tabs and one comma: what may separate two children on one line. */
const INLINE_SEPARATOR = /^[ \t]*,[ \t]*$/;

/**
 * Removes the child at `index` of an object or array by deleting exactly its own text, so that neighbours keep
 * their formatting and comments (jsonc-parser's `modify` re-formats the next sibling and drops or moves the
 * comments around it):
 *   - a child on lines of its own loses those lines, including a `//` comment that ends its last line; when it was
 *     the last child, the comma after the previous child goes too (unless the file uses trailing commas);
 *   - a child that shares its line loses itself and the comma between it and a neighbour.
 * Comment lines above or below the child are kept. Returns undefined when the layout is anything else (the caller
 * falls back to `modify`).
 */
function removeChild(text: string, container: Node, index: number): string | undefined {
  const children = container.children ?? [];
  const child = children[index];
  if (!child) return undefined;
  const prev = children[index - 1];
  const next = children[index + 1];
  const start = child.offset;
  const end = child.offset + child.length;

  const { startsLine } = lineIndent(text, start);
  const tail = /^[ \t]*(,?)[ \t]*(\/\/[^\r\n]*)?(\r?\n)/.exec(text.slice(end));
  if (startsLine && tail) {
    let lineStart = start;
    while (lineStart > 0 && text[lineStart - 1] !== "\n") lineStart--;
    const hadComma = tail[1] === ",";
    if (next && !hadComma) return undefined;
    let out = text.slice(0, lineStart) + text.slice(end + tail[0].length);
    if (!next && !hadComma && prev) {
      // The previous child becomes the last one: drop the comma right after it (its comment stays).
      const prevEnd = prev.offset + prev.length;
      const comma = /^[ \t]*,/.exec(text.slice(prevEnd, lineStart));
      if (!comma) return undefined;
      const at = prevEnd + comma[0].length - 1;
      out = out.slice(0, at) + out.slice(at + 1);
    }
    return out;
  }

  if (next && INLINE_SEPARATOR.test(text.slice(end, next.offset))) {
    return text.slice(0, start) + text.slice(next.offset);
  }
  if (!next && prev) {
    const prevEnd = prev.offset + prev.length;
    if (INLINE_SEPARATOR.test(text.slice(prevEnd, start))) return text.slice(0, prevEnd) + text.slice(end);
  }
  return undefined;
}

/** `removeChild` for the value at `path`, checked to parse to exactly the old value without it; else undefined. */
function removeMinimal(text: string, tree: Node, path: JSONPath): string | undefined {
  const parentPath = path.slice(0, -1);
  const { node: container, depth } = descend(tree, parentPath);
  if (depth < parentPath.length) return undefined;
  const last = path[path.length - 1];
  let index = -1;
  if (container.type === "array" && typeof last === "number") {
    index = last;
  } else if (container.type === "object" && typeof last === "string") {
    const matches = (container.children ?? []).flatMap((property, i) =>
      property.type === "property" && property.children?.[0]?.value === last ? [i] : [],
    );
    // A duplicated key: JSON.parse keeps the last one, so removing one copy is not a plain removal.
    if (matches.length !== 1) return undefined;
    index = matches[0] as number;
  }
  if (index < 0) return undefined;
  const out = removeChild(text, container, index);
  if (out === undefined) return undefined;
  const errors: ParseError[] = [];
  const after: unknown = parse(out, errors, { allowTrailingComma: true });
  if (errors.length > 0) return undefined;
  const expected: unknown = parse(text, [], { allowTrailingComma: true });
  if (!isPlainObject(expected)) return undefined;
  applyToValue(expected, { path, value: undefined });
  return deepEqual(after, expected) ? out : undefined;
}

function applyOne(text: string, edit: JsonEdit, fmt: TextFormatting): string {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  if (!tree) throw new ConfigEditError("parse-error", "The text does not parse");
  const { node, depth } = descend(tree, edit.path);
  const options = {
    formattingOptions: {
      insertSpaces: fmt.insertSpaces,
      tabSize: fmt.tabSize,
      eol: fmt.eol,
      insertFinalNewline: false,
    },
  };

  if (edit.value === undefined) {
    if (depth < edit.path.length) return text; // nothing to remove
    const minimal = removeMinimal(text, tree, edit.path);
    if (minimal !== undefined) return minimal;
    return applyEdits(text, modify(text, edit.path, undefined, options));
  }

  if (depth < edit.path.length) {
    const segment = edit.path[depth];
    const rest = edit.path.slice(depth + 1);
    const nested = nest(rest, edit.value);
    if (nested !== undefined) {
      if (node.type === "object" && typeof segment === "string") {
        const appended = appendToContainer(text, node, segment, nested, fmt);
        if (appended !== undefined) return appended;
      } else if (node.type === "array" && typeof segment === "number" && rest.length === 0) {
        const appended = appendToContainer(text, node, undefined, nested, fmt);
        if (appended !== undefined) return appended;
      }
    }
  }
  const isArrayAppend = typeof edit.path[edit.path.length - 1] === "number" && depth < edit.path.length;
  return applyEdits(text, modify(text, edit.path, edit.value, { ...options, isArrayInsertion: isArrayAppend }));
}

/** The same edit on a plain value (what the text must parse to afterwards). Own properties only (audit B-6). */
function applyToValue(root: Record<string, unknown>, edit: JsonEdit): void {
  let current: unknown = root;
  const path = edit.path;
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i] as string | number;
    const container = current as Record<string | number, unknown>;
    let next = ownValue(container, segment);
    if (typeof next !== "object" || next === null) {
      if (edit.value === undefined) return;
      next = {};
      setOwn(container, segment, next);
    }
    current = next;
  }
  const lastSegment = path[path.length - 1];
  if (lastSegment === undefined) return;
  if (Array.isArray(current)) {
    const index = lastSegment as number;
    if (edit.value === undefined) {
      if (index >= 0 && index < current.length) current.splice(index, 1);
    } else if (index < 0 || index >= current.length) current.push(edit.value);
    else current[index] = edit.value;
    return;
  }
  const container = current as Record<string, unknown>;
  if (edit.value === undefined) delete container[lastSegment as string];
  else setOwn(container, lastSegment, edit.value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Applies `edits` in order with minimal text changes. The input must parse with Pi's rules for `format`
 * (an empty text starts a new file). The result is verified to parse to exactly the expected value and
 * keeps the line endings and final newline of the input; a BOM is dropped. Throws ConfigEditError.
 */
export function applyJsonEdits(text: string, edits: readonly JsonEdit[], format: ConfigFileFormat): string {
  const parsed = parseConfigText(text, format);
  if (!parsed.ok) throw new ConfigEditError("parse-error", parsed.error.message, parsed.error);
  const fmt = detectFormatting(text);
  for (const edit of edits) {
    if (edit.path.length === 0) throw new ConfigEditError("invalid-path", "An edit needs a non-empty path");
    // `__proto__`, `constructor` and `prototype` reach Object.prototype when used as names (audit B-6).
    if (edit.path.some(isUnsafeKey) || hasUnsafeKey(edit.value)) {
      throw new ConfigEditError("invalid-path", "An edit cannot use __proto__, constructor or prototype as a key");
    }
  }

  const isNew = stripBom(text).trim() === "";
  let body = isNew ? "{}" : stripBom(text);
  const expected = structuredClone(parsed.value);
  for (const edit of edits) {
    body = applyOne(body, edit, fmt);
    applyToValue(expected, edit);
  }
  if ((isNew || fmt.finalNewline) && !body.endsWith("\n")) body += fmt.eol;
  // A byte order mark is never written back: Pi reads mcp.json and settings.json with a plain `JSON.parse`, which
  // fails on one (only models.json is read with `stripBom`). Writing the file is how such a file gets repaired.
  const result = body;

  const check = parseConfigText(result, format);
  if (!check.ok)
    throw new ConfigEditError("verification-failed", `The edited text does not parse: ${check.error.message}`);
  if (findBlockComment(stripBom(result)) >= 0 && findBlockComment(stripBom(text)) < 0) {
    throw new ConfigEditError("verification-failed", "The edit introduced a block comment");
  }
  if (!deepEqual(check.value, expected)) {
    throw new ConfigEditError("verification-failed", "The edited text does not contain the expected value");
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------------------------------------

export interface ProposalInput {
  target: ConfigTarget;
  kind: ProposalKind;
  /** Current text ("" when the file does not exist). */
  before: string;
  after: string;
  summary: ProposalSummaryItem[];
  followUp?: ProposalFollowUp[];
  /** Defaults to the hash of `before`, or null when the file does not exist. */
  baseHash?: string | null;
  id?: string;
  now?: number;
}

export function buildProposal(input: ProposalInput): ConfigProposal {
  const baseHash = input.baseHash !== undefined ? input.baseHash : input.target.exists ? sha256(input.before) : null;
  const summary = [...input.summary];
  if (!input.target.exists && !summary.some((item) => item.code === "file-created")) {
    summary.unshift({ code: "file-created", params: { path: input.target.path } });
  }
  return {
    id: input.id ?? randomUUID(),
    target: { ...input.target },
    kind: input.kind,
    baseHash,
    before: input.before,
    after: input.after,
    summary,
    affectsCli: true,
    followUp: [...(input.followUp ?? [])],
    createdAt: input.now ?? Date.now(),
  };
}
