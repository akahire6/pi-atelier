// Expansion of the attachment tray into the prompt text. Deterministic and pure: the result is exactly what the
// model receives and what the user row shows as `sentText` (transparency: nothing is added that the user cannot
// see). Files and folders are sent as path references that the model reads with its own tools; only selections,
// problems and terminal text are pasted, within a token budget.
//
// Format: the typed text (trailing whitespace removed), a blank line, then one block per `on` chip in tray order.
// Blocks are separated by a blank line; consecutive path references share one block, one per line.
//
//   file        @src/auth.ts                     (a range: @src/auth.ts#L10-L24)
//   folder      @src/lib/
//   selection   @src/auth.ts#L10-L24
//               ```typescript
//               <the selected lines>
//               ```
//   problems    Problems in @src/auth.ts:         (several files: "Problems:" and "- @src/a.ts#L12 error …")
//               - L12:5 error [ts 2322]: Type 'string' is not assignable to type 'number'.
//   terminal    Terminal selection (zsh):
//               ```text
//               <the selected terminal text>
//               ```
//   image       not in the text: sent as an image part of the same message
//
// A file or folder chip whose reference the user already typed (`@src/auth.ts` in the text) is not written again.
// Paths are relative to the session's directory when inside it (quoted when they contain spaces). The fence is
// longer than any backtick run in the content. Pasted content shares one budget (`pasteBudgetTokens`); content
// that does not fit is cut at a line boundary and followed by an explicit line such as
//   [truncated by pi-atelier: ~1980/~5210 tokens. Full: @src/auth.ts#L10-L240]
// (terminal text keeps its beginning and end, with that line in between).

import { estimateTokens, formatTruncationMarker, truncateToTokens } from "@shared/budget";
import type { ImageContent } from "@shared/protocol/pi-rpc";
import type { TrayPayload } from "./chips";
import { displayPath, referenceKey, referenceText, typedReferenceKeys } from "./paths";

/** Short fence tags for VS Code language ids whose id is not what Markdown expects. */
const FENCE_LANGUAGE: Record<string, string> = {
  plaintext: "",
  typescriptreact: "tsx",
  javascriptreact: "jsx",
  shellscript: "sh",
};

/** Problem messages longer than this are cut. */
const MESSAGE_MAX_CHARS = 500;

function fenceFor(content: string): string {
  let longest = 0;
  for (const run of content.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return "`".repeat(Math.max(3, longest + 1));
}

function fenceLanguage(languageId: string | undefined): string {
  if (!languageId) return "";
  const mapped = FENCE_LANGUAGE[languageId];
  return mapped ?? (/^[\w+#.-]+$/.test(languageId) ? languageId : "");
}

/** LF line ends, without the final line break. */
function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}

function fenced(content: string, language: string): string {
  const fence = fenceFor(content);
  return content === "" ? `${fence}${language}\n${fence}` : `${fence}${language}\n${content}\n${fence}`;
}

function problemTag(source: string | undefined, code: string | undefined): string {
  const parts = [source, code].filter((p): p is string => p !== undefined && p !== "");
  return parts.length > 0 ? ` [${parts.join(" ")}]` : "";
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > MESSAGE_MAX_CHARS ? `${chars.slice(0, MESSAGE_MAX_CHARS - 1).join("")}…` : flat;
}

/** What a block costs against the paste budget (the pasted content only; headers are tiny). */
export function pastedTokens(payload: TrayPayload, cwd: string): number {
  switch (payload.kind) {
    case "selection":
      return estimateTokens(normalizeText(payload.text));
    case "terminal":
      return estimateTokens(normalizeText(payload.text));
    case "diagnostics":
      return estimateTokens(problemLines(payload, cwd).join("\n"));
    default:
      return 0;
  }
}

function problemLines(payload: Extract<TrayPayload, { kind: "diagnostics" }>, cwd: string): string[] {
  const lines = payload.items.map((d) => {
    const where =
      payload.abs !== undefined
        ? `L${d.line}:${d.column}`
        : referenceText(displayPath(d.abs, cwd), { range: { start: d.line, end: d.line } });
    return `- ${where} ${d.severity}${problemTag(d.source, d.code)}: ${oneLine(d.message)}`;
  });
  if (payload.total > payload.items.length) lines.push(`- (${payload.total - payload.items.length} more not listed)`);
  return lines;
}

/**
 * The text block of one chip; `cap` limits the pasted content (undefined: no limit). Images render as "" (they
 * travel as image parts).
 */
export function renderPayload(payload: TrayPayload, cwd: string, cap?: number): string {
  switch (payload.kind) {
    case "file":
      return payload.range
        ? referenceText(displayPath(payload.abs, cwd), { range: payload.range })
        : referenceText(displayPath(payload.abs, cwd));
    case "folder":
      return referenceText(displayPath(payload.abs, cwd), { folder: true });
    case "selection": {
      const header = referenceText(displayPath(payload.abs, cwd), { range: payload.range });
      const body = normalizeText(payload.text);
      const language = fenceLanguage(payload.languageId);
      if (cap === undefined || estimateTokens(body) <= cap) return `${header}\n${fenced(body, language)}`;
      const cut = truncateToTokens(body, cap, "head");
      const kept = cut.head.replace(/\n$/, "");
      return `${header}\n${fenced(kept, language)}\n${formatTruncationMarker(cut.keptTokens, cut.totalTokens, header)}`;
    }
    case "diagnostics": {
      const header =
        payload.abs !== undefined ? `Problems in ${referenceText(displayPath(payload.abs, cwd))}:` : "Problems:";
      const lines = problemLines(payload, cwd);
      const total = estimateTokens(lines.join("\n"));
      if (cap === undefined || total <= cap) return [header, ...lines].join("\n");
      const kept: string[] = [];
      let used = 0;
      for (const line of lines) {
        const cost = estimateTokens(`${line}\n`);
        if (used + cost > cap) break;
        kept.push(line);
        used += cost;
      }
      return [header, ...kept, formatTruncationMarker(estimateTokens(kept.join("\n")), total)].join("\n");
    }
    case "terminal": {
      const header = payload.name ? `Terminal selection (${payload.name}):` : "Terminal selection:";
      const body = normalizeText(payload.text).replace(/\s+$/, "");
      if (cap === undefined || estimateTokens(body) <= cap) return `${header}\n${fenced(body, "text")}`;
      const cut = truncateToTokens(body, cap, "headTail");
      const marker = formatTruncationMarker(cut.keptTokens, cut.totalTokens);
      const head = cut.head.replace(/\n$/, "");
      const tail = cut.tail.replace(/^\n/, "");
      const inner = [head, marker, tail].filter((part) => part !== "").join("\n");
      return `${header}\n${fenced(inner, "text")}`;
    }
    case "image":
      return "";
  }
}

export interface ExpandInput {
  /** What the user typed. */
  typed: string;
  /** The `on` chips, in tray order. */
  payloads: readonly TrayPayload[];
  /** The session's working directory (paths are written relative to it). */
  cwd: string;
  /** Token budget shared by all pasted content (see `pasteBudgetTokens`). */
  budgetTokens: number;
}

export interface ExpandResult {
  /** The prompt text: also the user row's `sentText`. */
  message: string;
  /** Image parts of the same message. */
  images: ImageContent[];
  /** True when some pasted content was cut to the budget. */
  truncated: boolean;
}

/** Expands the typed text and the chips into the message the model receives. */
export function expandPrompt(input: ExpandInput): ExpandResult {
  const typedKeys = typedReferenceKeys(input.typed, input.cwd);
  const images: ImageContent[] = [];
  const blocks: { text: string; reference: boolean }[] = [];
  let remaining = Math.max(0, Math.floor(input.budgetTokens));
  let truncated = false;

  for (const payload of input.payloads) {
    switch (payload.kind) {
      case "image":
        images.push({ type: "image", data: payload.data, mimeType: payload.mime });
        continue;
      case "file":
      case "folder": {
        const key = referenceKey(payload.abs, payload.kind === "file" ? payload.range : undefined);
        if (typedKeys.has(key)) continue;
        blocks.push({ text: renderPayload(payload, input.cwd), reference: true });
        continue;
      }
      default: {
        const cost = pastedTokens(payload, input.cwd);
        if (cost > remaining) truncated = true;
        blocks.push({ text: renderPayload(payload, input.cwd, remaining), reference: false });
        remaining = Math.max(0, remaining - cost);
      }
    }
  }

  if (blocks.length === 0) return { message: input.typed, images, truncated };
  let message = input.typed.replace(/\s+$/, "");
  blocks.forEach((block, i) => {
    const previous = blocks[i - 1];
    const separator = i === 0 ? (message === "" ? "" : "\n\n") : previous?.reference && block.reference ? "\n" : "\n\n";
    message += separator + block.text;
  });
  return { message, images, truncated };
}
