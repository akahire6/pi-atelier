// Chip rules for the attachment tray: what each attachment carries, when an editor fact is attached (`on`) or only
// suggested, the paste budget, de-duplication keys, and the chip view model. Pure.
//
// Defaults (docs/design/webview.md §9): the editor selection is attached automatically unless it is large
// (more than SELECTION_AUTO_MAX_LINES lines, or more estimated tokens than `selectionAutoMaxTokens` or the paste
// budget of the current context window), then it is only suggested. The active file is suggested and, when
// accepted, sent as a path reference.

import { compactionBudget, estimateTokens } from "@shared/budget";
import type { AttachmentVM, ImageRef } from "@shared/protocol/viewmodel";
import { baseName, displayPath, type LineRange, rangeLabel, rangeSuffix, referenceKey } from "./paths";
import { renderPayload } from "./prompt";
import type { AttachPolicy, IdeContext, IdeDiagnostic, IdeSelection, IdeSeverity } from "./types";

/** What a chip sends. Paths are absolute; they are written relative to the session's directory when sent. */
export type TrayPayload =
  | { kind: "file"; abs: string; range?: LineRange }
  | { kind: "folder"; abs: string }
  | { kind: "selection"; abs: string; range: LineRange; text: string; languageId?: string }
  /** `abs` absent: problems of several files. */
  | { kind: "diagnostics"; abs?: string; items: IdeDiagnostic[]; total: number }
  | { kind: "terminal"; name?: string; text: string }
  | { kind: "image"; mime: string; data: string; name?: string; ref: ImageRef };

/** Larger selections are only suggested. */
export const SELECTION_AUTO_MAX_LINES = 200;
/** Problems listed in one chip. */
export const MAX_PROBLEMS = 50;
/** Images: at most this many bytes (the composer enforces the same limit). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Tokens that pasted attachments (selection, problems, terminal text) may add to one message:
 *   clamp(min(0.25 × W, 0.5 × (W − used − reserve)), 500, 32000)
 * where W is the context window and `reserve` the compaction reserve for W.
 */
export function pasteBudgetTokens(contextWindow: number, usedTokens: number | null = null): number {
  const w = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 0;
  const used = usedTokens !== null && Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0;
  const reserve = compactionBudget(w).reserve;
  return clamp(Math.round(Math.min(0.25 * w, 0.5 * (w - used - reserve))), 500, 32_000);
}

/** Lines in a selection's range. */
export function lineCount(range: LineRange): number {
  return range.end - range.start + 1;
}

/**
 * The state of the editor-selection chip under a policy, or undefined for no chip. `auto` demotes a selection
 * to a suggestion when it is longer than SELECTION_AUTO_MAX_LINES lines or larger than
 * min(`autoMaxTokens`, `budgetTokens`) estimated tokens.
 */
export function selectionChipState(
  policy: AttachPolicy,
  selection: IdeSelection | undefined,
  autoMaxTokens: number,
  budgetTokens: number,
): "on" | "suggested" | undefined {
  if (policy === "off" || !selection || selection.text.trim() === "") return undefined;
  if (policy === "suggest") return "suggested";
  const tokens = estimateTokens(selection.text);
  const large = lineCount(selection) > SELECTION_AUTO_MAX_LINES || tokens > Math.min(autoMaxTokens, budgetTokens);
  return large ? "suggested" : "on";
}

/** The state of the active-file chip under a policy, or undefined for no chip. */
export function activeFileChipState(policy: AttachPolicy): "on" | "suggested" | undefined {
  return policy === "off" ? undefined : policy === "auto" ? "on" : "suggested";
}

// ---------------------------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------------------------

const SEVERITY_ORDER: Record<IdeSeverity, number> = { error: 0, warning: 1, info: 2, hint: 3 };

/** Errors and warnings, ordered by file, line, column. */
export function relevantProblems(items: readonly IdeDiagnostic[]): IdeDiagnostic[] {
  return items
    .filter((d) => d.severity === "error" || d.severity === "warning")
    .sort(
      (a, b) =>
        (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0) ||
        a.line - b.line ||
        a.column - b.column ||
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
    );
}

/**
 * The problems a `diagnostics` chip attaches: those of `abs` when given; otherwise those of the active file when
 * it has any, else those of the whole workspace. Undefined when there are none.
 */
export function pickProblems(
  ide: IdeContext,
  abs?: string,
): { abs?: string; items: IdeDiagnostic[]; total: number } | undefined {
  const scoped = (file: string) => {
    const all = relevantProblems(ide.diagnostics(file));
    return all.length > 0 ? { abs: file, items: all.slice(0, MAX_PROBLEMS), total: all.length } : undefined;
  };
  if (abs !== undefined) return scoped(abs);
  const active = ide.activeFile();
  const inActive = active ? scoped(active.abs) : undefined;
  if (inActive) return inActive;
  const all = relevantProblems(ide.diagnostics());
  return all.length > 0 ? { items: all.slice(0, MAX_PROBLEMS), total: all.length } : undefined;
}

/** Detail of the "Problems" mention item: `src/auth.ts (3)` or `(12)` for several files. */
export function problemSummary(ide: IdeContext, cwd: string): { detail: string } | undefined {
  const picked = pickProblems(ide);
  if (!picked) return undefined;
  return { detail: picked.abs ? `${displayPath(picked.abs, cwd)} (${picked.total})` : `(${picked.total})` };
}

// ---------------------------------------------------------------------------------------------
// Keys and view models
// ---------------------------------------------------------------------------------------------

/** Small stable hash of a string (FNV-1a), for de-duplication keys. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Two chips with the same key are the same attachment. */
export function payloadKey(payload: TrayPayload): string {
  switch (payload.kind) {
    case "file":
      return `file:${referenceKey(payload.abs, payload.range)}`;
    case "folder":
      return `folder:${referenceKey(payload.abs)}`;
    case "selection":
      return `selection:${referenceKey(payload.abs, payload.range)}:${payload.text.length}:${hashText(payload.text)}`;
    case "diagnostics":
      return `diagnostics:${payload.abs ?? "*"}`;
    case "terminal":
      return `terminal:${payload.text.length}:${hashText(payload.text)}`;
    case "image":
      return `image:${payload.mime}:${payload.data.length}:${hashText(payload.data)}`;
  }
}

/** The path a chip is about, if any. */
export function payloadPath(payload: TrayPayload): string | undefined {
  return payload.kind === "file" ||
    payload.kind === "folder" ||
    payload.kind === "selection" ||
    (payload.kind === "diagnostics" && payload.abs !== undefined)
    ? payload.abs
    : undefined;
}

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function firstLine(text: string, max = 80): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const chars = Array.from(line.trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

/** The chip shown in the tray (and on the user row once sent). Labels and details are raw data, not sentences. */
export function attachmentVM(
  id: string,
  payload: TrayPayload,
  state: "on" | "suggested",
  origin: "auto" | "user",
  cwd: string,
): AttachmentVM {
  const base = { id, state, origin };
  switch (payload.kind) {
    case "file": {
      const display = displayPath(payload.abs, cwd);
      const vm: AttachmentVM = {
        ...base,
        kind: "file",
        label: payload.range ? `${baseName(display)}:${rangeLabel(payload.range)}` : baseName(display),
        detail: `${display}${rangeSuffix(payload.range)}`,
        path: display,
        estTokens: estimateTokens(renderPayload(payload, cwd)),
        inline: false,
      };
      if (payload.range) vm.range = { ...payload.range };
      return vm;
    }
    case "folder": {
      const display = displayPath(payload.abs, cwd);
      return {
        ...base,
        kind: "folder",
        label: `${baseName(display)}/`,
        detail: `${display}/`,
        path: display,
        estTokens: estimateTokens(renderPayload(payload, cwd)),
        inline: false,
      };
    }
    case "selection": {
      const display = displayPath(payload.abs, cwd);
      return {
        ...base,
        kind: "selection",
        label: `${baseName(display)}:${rangeLabel(payload.range)}`,
        detail: `${display}${rangeSuffix(payload.range)}`,
        path: display,
        range: { ...payload.range },
        estTokens: estimateTokens(renderPayload(payload, cwd)),
        inline: true,
      };
    }
    case "diagnostics": {
      const files = [...new Set(payload.items.map((d) => displayPath(d.abs, cwd)))];
      const vm: AttachmentVM = {
        ...base,
        kind: "diagnostics",
        label: payload.abs
          ? `${baseName(displayPath(payload.abs, cwd))} (${payload.total})`
          : `${baseName(cwd)} (${payload.total})`,
        detail: payload.abs
          ? displayPath(payload.abs, cwd)
          : `${files.slice(0, 3).join(", ")}${files.length > 3 ? ", …" : ""}`,
        estTokens: estimateTokens(renderPayload(payload, cwd)),
        inline: true,
      };
      if (payload.abs) vm.path = displayPath(payload.abs, cwd);
      return vm;
    }
    case "terminal":
      return {
        ...base,
        kind: "terminal",
        label: payload.name ?? "terminal",
        detail: firstLine(payload.text),
        estTokens: estimateTokens(renderPayload(payload, cwd)),
        inline: true,
      };
    case "image":
      return {
        ...base,
        kind: "image",
        label: payload.name ?? `image.${IMAGE_EXT[payload.mime] ?? "img"}`,
        image: { ...payload.ref },
        inline: true,
      };
  }
}

// ---------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------

/** Decoded size of base64 data. */
export function base64Size(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** Leading bytes of each accepted image type. */
function magicMatches(mime: string, head: Uint8Array): boolean {
  const at = (i: number) => head[i] ?? -1;
  switch (mime) {
    case "image/png":
      return at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47;
    case "image/jpeg":
      return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
    case "image/gif":
      return at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38;
    case "image/webp":
      return at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45;
    default:
      return false;
  }
}

function decodeHead(data: string, bytes: number): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const chars = data.slice(0, Math.ceil(bytes / 3) * 4).replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of chars) {
    const value = alphabet.indexOf(ch);
    if (value === -1) break;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out.slice(0, bytes));
}

/**
 * Checks a pasted image: base64 alphabet, decoded size (1 byte to MAX_IMAGE_BYTES) and that the bytes start like
 * the declared type. Returns a reason, or null when the image is acceptable.
 */
export function checkImageData(mime: string, data: string): string | null {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) return `unsupported image type ${mime.slice(0, 40)}`;
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return "invalid base64 data";
  const size = base64Size(data);
  if (size === 0) return "empty image";
  if (size > MAX_IMAGE_BYTES) return `image too large (${size} bytes, at most ${MAX_IMAGE_BYTES})`;
  if (!magicMatches(mime, decodeHead(data, 12))) return `the data is not a ${mime} image`;
  return null;
}
