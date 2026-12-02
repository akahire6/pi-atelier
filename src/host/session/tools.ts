// Tool calls → view-model fields: card titles, header details, file references, previews and results.
// Pure functions; the transcript decides when to call them.

import { parseMcpToolName, relativePath, resolveToolPath, toolKindOf } from "@shared/approval";
import { estimateTokens, TRUNCATION_MARKER_PREFIX } from "@shared/budget";
import type { ToolKind } from "@shared/protocol/common";
import type {
  FileRefVM,
  ResultBlock,
  ToolCallVM,
  ToolPreviewVM,
  ToolResultMeta,
  ToolResultVM,
} from "@shared/protocol/viewmodel";
import { type BodyStore, blocksText, safeJson } from "./bodies";

/** Rough token cost of one image in the model's context. */
export const IMAGE_TOKEN_ESTIMATE = 1_200;
/** Largest `args` object kept in the view model; bigger ones are rendered from title / preview only. */
export const ARGS_OBJECT_MAX_CHARS = 16 * 1024;
/** Largest text shown as a code preview of a read result. */
const CODE_PREVIEW_MAX_CHARS = 8 * 1024;

export interface PathContext {
  cwd: string;
  home: string;
}

type Args = Record<string, unknown>;

function isArgs(value: unknown): value is Args {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(args: Args, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function num(args: Args, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** One line, at most `max` characters. */
export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/** Resolves a tool path argument to `{ path (display), abs }`. */
export function fileRef(raw: string, ctx: PathContext): FileRefVM {
  const abs = resolveToolPath(raw, ctx.cwd, ctx.home);
  const rel = relativePath(ctx.cwd, abs);
  return { path: rel === undefined || rel === "" ? abs : rel, abs };
}

export function newToolCall(id: string, name: string): ToolCallVM {
  const kind = toolKindOf(name);
  const call: ToolCallVM = { id, name, kind, phase: "args", argsText: "", title: defaultTitle(name, kind) };
  if (kind === "mcp") {
    const parts = parseMcpToolName(name);
    if (parts) {
      call.server = parts.server;
      call.serverTool = parts.tool;
      call.title = `${parts.server} › ${parts.tool}`;
    }
  }
  return call;
}

function defaultTitle(name: string, kind: ToolKind): string {
  if (kind === "mcp") {
    const parts = parseMcpToolName(name);
    if (parts) return `${parts.server} › ${parts.tool}`;
  }
  return name;
}

export interface ToolView {
  title: string;
  meta?: string;
  file?: FileRefVM;
}

/** Header fields derived from (possibly partial) arguments. */
export function deriveView(name: string, kind: ToolKind, args: unknown, ctx: PathContext): ToolView {
  const view: ToolView = { title: defaultTitle(name, kind) };
  if (!isArgs(args)) return view;
  switch (kind) {
    case "read": {
      const path = str(args, "path", "file_path");
      if (path) {
        view.file = fileRef(path, ctx);
        view.title = view.file.path;
        const offset = num(args, "offset");
        const limit = num(args, "limit");
        if (offset !== undefined || limit !== undefined) {
          const start = Math.max(1, offset ?? 1);
          if (limit !== undefined && limit > 0) {
            view.meta = `${start}-${start + limit - 1}`;
            view.file.range = { start, end: start + limit - 1 };
          } else view.meta = `${start}-`;
        }
      }
      return view;
    }
    case "edit":
    case "write": {
      const path = str(args, "path", "file_path");
      if (path) {
        view.file = fileRef(path, ctx);
        view.title = view.file.path;
      }
      return view;
    }
    case "bash": {
      const command = str(args, "command");
      if (command) view.title = oneLine(command);
      return view;
    }
    case "grep":
    case "find": {
      const pattern = str(args, "pattern");
      if (pattern) view.title = oneLine(pattern);
      const path = str(args, "path");
      if (path) view.meta = path;
      return view;
    }
    case "ls": {
      view.title = str(args, "path") ?? ".";
      return view;
    }
    case "webSearch":
    case "toolSearch": {
      const query = str(args, "query", "q");
      if (query) view.title = oneLine(query);
      return view;
    }
    case "webFetch": {
      const url = str(args, "url");
      if (url) view.title = oneLine(url, 400);
      return view;
    }
    case "codemode": {
      const script = str(args, "script", "code", "source");
      if (script) view.title = `script (${script.split("\n").length} lines)`;
      return view;
    }
    default:
      return view;
  }
}

/** A provisional code preview (the content a `write` is about to put on disk, a codemode script). */
export function codePreview(kind: ToolKind, args: unknown): ToolPreviewVM | undefined {
  if (!isArgs(args)) return undefined;
  if (kind === "codemode") {
    const script = str(args, "script", "code", "source");
    return script ? { t: "code", text: script, lang: "js" } : undefined;
  }
  return undefined;
}

/** `args` for the view model, or undefined when the object is too large (title and preview cover it). */
export function argsForView(args: unknown): unknown {
  if (args === undefined) return undefined;
  return safeJson(args).length <= ARGS_OBJECT_MAX_CHARS ? args : undefined;
}

export function languageOf(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  if (dot === -1 || dot < path.lastIndexOf("/")) return undefined;
  const ext = path.slice(dot + 1).toLowerCase();
  const map: Record<string, string> = {
    ts: "ts",
    tsx: "tsx",
    mts: "ts",
    cts: "ts",
    js: "js",
    jsx: "jsx",
    mjs: "js",
    cjs: "js",
    json: "json",
    md: "md",
    py: "python",
    rs: "rust",
    go: "go",
    java: "java",
    rb: "ruby",
    sh: "bash",
    css: "css",
    html: "html",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    c: "c",
    h: "c",
    cpp: "cpp",
    cs: "csharp",
    swift: "swift",
    kt: "kotlin",
    php: "php",
    sql: "sql",
  };
  return map[ext] ?? ext;
}

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

export interface RawToolResult {
  content: unknown;
  details?: unknown;
  structuredContent?: unknown;
  isError: boolean;
}

export interface ResultView {
  result: ToolResultVM;
  /** Header detail derived from the result (`exit 1`, `3 matches`), when the call has none of its own. */
  meta?: string;
  /** A preview derived from the result (code of a read, terminal output of bash). */
  preview?: ToolPreviewVM;
}

/** Builds the result of a tool call. Image data goes into the body store; large text is deferred. */
export function buildResult(
  kind: ToolKind,
  raw: RawToolResult,
  bodies: BodyStore,
  context: { args?: unknown; file?: FileRefVM },
): ResultView {
  const blocks: ResultBlock[] = bodies.contentBlocks(raw.content);
  if (
    raw.structuredContent !== undefined &&
    raw.structuredContent !== null &&
    (kind === "mcp" || kind === "other" || kind === "codemode" || kind === "toolSearch")
  ) {
    blocks.push({ t: "json", value: raw.structuredContent });
  }
  const text = blocksText(blocks);
  const images = blocks.filter((b) => b.t === "image").length;
  const result: ToolResultVM = {
    body: bodies.body(blocks),
    isError: raw.isError,
    estTokens: estimateTokens(text) + images * IMAGE_TOKEN_ESTIMATE,
  };
  const details = isArgs(raw.details) ? raw.details : undefined;
  if (details) {
    const truncation = details.truncation;
    if (isArgs(truncation) && truncation.truncated === true) result.truncated = true;
    const full = details.fullOutputPath ?? details.full_output_path;
    if (typeof full === "string" && full !== "") {
      result.fullOutputPath = full;
      result.truncated = true;
    }
  }
  const meta = resultMeta(kind, text, details, raw.structuredContent);
  if (Object.keys(meta).length > 0) result.meta = meta;

  const view: ResultView = { result };
  const header = headerMeta(kind, meta);
  if (header !== undefined) view.meta = header;
  if (kind === "read" && !raw.isError && images === 0 && text.length > 0 && text.length <= CODE_PREVIEW_MAX_CHARS) {
    const preview: ToolPreviewVM = { t: "code", text };
    const lang = context.file ? languageOf(context.file.path) : undefined;
    if (lang !== undefined) preview.lang = lang;
    const offset = isArgs(context.args) ? num(context.args, "offset") : undefined;
    preview.startLine = Math.max(1, offset ?? 1);
    view.preview = preview;
  }
  return view;
}

const EXIT_CODE = /Command exited with code (-?\d+)\s*$/;
const LIMIT_NOTICE = /\[[^\]]*limit reached[^\]]*\]\s*$/;

function resultMeta(kind: ToolKind, text: string, details: Args | undefined, structured: unknown): ToolResultMeta {
  const meta: ToolResultMeta = {};
  const trimmed = trimmedMarker(text);
  if (trimmed) meta.trimmed = trimmed;
  switch (kind) {
    case "bash": {
      const fromStructured = isArgs(structured) ? num(structured, "exit_code") : undefined;
      const match = EXIT_CODE.exec(text);
      const code = fromStructured ?? (match ? Number(match[1]) : undefined);
      if (code !== undefined) meta.exitCode = code;
      else if (text !== "" && !/Command (aborted|timed out|terminated)/.test(text)) meta.exitCode = 0;
      meta.lines = countLines(text);
      break;
    }
    case "read":
      meta.lines = countLines(text);
      break;
    case "grep": {
      const body = text.replace(LIMIT_NOTICE, "");
      const files = new Set<string>();
      let matches = 0;
      for (const line of body.split("\n")) {
        const m = /^(.+?)[:-](\d+)[:-]/.exec(line);
        if (m && line.charAt(m[1]?.length ?? 0) === ":") {
          matches++;
          files.add(m[1] ?? "");
        }
      }
      meta.matches = matches;
      meta.files = files.size;
      if (LIMIT_NOTICE.test(text)) meta.limitReached = true;
      break;
    }
    case "find":
    case "ls": {
      const body = text.replace(LIMIT_NOTICE, "").trim();
      meta.files = body === "" ? 0 : body.split("\n").length;
      if (LIMIT_NOTICE.test(text)) meta.limitReached = true;
      break;
    }
    case "webSearch": {
      meta.untrusted = true;
      const results = details?.results;
      if (Array.isArray(results)) meta.results = results.length;
      else if (details && typeof details.count === "number") meta.results = details.count;
      break;
    }
    case "webFetch": {
      meta.untrusted = true;
      if (details) {
        if (typeof details.url === "string") meta.url = details.url;
        if (typeof details.finalUrl === "string") meta.finalUrl = details.finalUrl;
        if (typeof details.page === "number") meta.page = details.page;
        if (typeof details.pages === "number") meta.pages = details.pages;
        if (typeof details.bytes === "number") meta.bytes = details.bytes;
      }
      break;
    }
    default:
      break;
  }
  return meta;
}

function headerMeta(kind: ToolKind, meta: ToolResultMeta): string | undefined {
  switch (kind) {
    case "bash":
      return meta.exitCode !== undefined && meta.exitCode !== 0 ? `exit ${meta.exitCode}` : undefined;
    case "grep":
      return meta.matches !== undefined
        ? `${meta.matches} ${meta.matches === 1 ? "match" : "matches"}${meta.limitReached ? " · limit reached" : ""}`
        : undefined;
    case "find":
    case "ls":
      return meta.files !== undefined
        ? `${meta.files} ${kind === "ls" ? "entries" : "files"}${meta.limitReached ? " · limit reached" : ""}`
        : undefined;
    case "webSearch":
      return meta.results !== undefined ? `${meta.results} results` : undefined;
    case "webFetch":
      return meta.page !== undefined && meta.pages !== undefined ? `page ${meta.page}/${meta.pages}` : undefined;
    default:
      return undefined;
  }
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Reads the guard extension's truncation marker (`[truncated by pi-atelier: ~K/~T tokens…]`). */
function trimmedMarker(text: string): ToolResultMeta["trimmed"] | undefined {
  const at = text.lastIndexOf(TRUNCATION_MARKER_PREFIX);
  if (at === -1) return undefined;
  const m = /~(\d+)\/~(\d+) tokens/.exec(text.slice(at));
  if (!m) return undefined;
  return { shownTokens: Number(m[1]), totalTokens: Number(m[2]) };
}

// ---------------------------------------------------------------------------------------------
// Refusals recorded in a session
// ---------------------------------------------------------------------------------------------

/**
 * Recognizes the refusal texts our approval policy produces (see `@shared/approval`), so a tool call read
 * back from a session file can be shown as denied rather than failed.
 */
export function recognizeDenial(text: string): { by: "user" | "policy" | "plan"; feedback?: string } | undefined {
  const trimmed = text.trim();
  if (/^The user rejected this /.test(trimmed)) {
    const at = trimmed.indexOf(" User feedback: ");
    return at === -1 ? { by: "user" } : { by: "user", feedback: trimmed.slice(at + " User feedback: ".length) };
  }
  if (trimmed.startsWith("Plan mode is active:")) return { by: "plan" };
  if (/is blocked by a rule the user set\./.test(trimmed)) return { by: "policy" };
  if (trimmed.startsWith("The approval request was cancelled")) return { by: "user" };
  if (trimmed.startsWith("Blocked: web_fetch")) return { by: "policy" };
  return undefined;
}
