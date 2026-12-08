// DiffVM construction: from before/after contents (gate previews, provisional edits) or from a unified patch
// (the `details.patch` of Pi's edit tool). Large diffs are kept within a byte budget: hunks beyond it are
// counted in `omittedHunks`, and a diff that cannot fit at all becomes `opaque: "tooLarge"`.

import type { DiffHunkVM, DiffLineVM, DiffVM } from "@shared/protocol/viewmodel";
import { parsePatch, type StructuredPatchHunk, structuredPatch } from "diff";

/** Line text kept in one DiffVM. The native diff editor shows everything. */
export const DIFF_BUDGET_CHARS = 64 * 1024;
/** Inputs larger than this are not diffed at all. */
const DIFF_INPUT_MAX_CHARS = 4 * 1024 * 1024;
/** Milliseconds the diff algorithm may spend before giving up. */
const DIFF_TIMEOUT_MS = 300;

export interface DiffTarget {
  /** Display path (workspace-relative when possible). */
  path: string;
  abs?: string;
}

function base(target: DiffTarget, isNew: boolean): DiffVM {
  const out: DiffVM = { path: target.path, isNew, added: 0, removed: 0, hunks: [] };
  if (target.abs !== undefined) out.abs = target.abs;
  return out;
}

export function opaqueDiff(target: DiffTarget, isNew: boolean, why: "binary" | "tooLarge"): DiffVM {
  return { ...base(target, isNew), opaque: why };
}

/** Diff of two full contents. `before === null` means the file does not exist yet. */
export function diffContents(target: DiffTarget, before: string | null, after: string): DiffVM {
  const isNew = before === null;
  const old = before ?? "";
  if (old.length + after.length > DIFF_INPUT_MAX_CHARS) return opaqueDiff(target, isNew, "tooLarge");
  const patch = structuredPatch("a", "b", old, after, undefined, undefined, { context: 3, timeout: DIFF_TIMEOUT_MS });
  if (!patch) return opaqueDiff(target, isNew, "tooLarge");
  return fromHunks(target, isNew, patch.hunks);
}

/** Diff from a unified patch text. Returns undefined when the text is not a patch. */
export function diffFromPatch(target: DiffTarget, patchText: string, isNew = false): DiffVM | undefined {
  let parsed: ReturnType<typeof parsePatch>;
  try {
    parsed = parsePatch(patchText);
  } catch {
    return undefined;
  }
  const hunks = parsed.flatMap((p) => p.hunks);
  if (hunks.length === 0) return undefined;
  return fromHunks(target, isNew, hunks);
}

function fromHunks(target: DiffTarget, isNew: boolean, hunks: readonly StructuredPatchHunk[]): DiffVM {
  const out = base(target, isNew);
  let budget = DIFF_BUDGET_CHARS;
  let omitted = 0;
  for (const hunk of hunks) {
    const lines = convertLines(hunk);
    // Line in the new file where the next change lands (a deletion sits before the next new line).
    let nextNew = Math.max(1, hunk.newStart);
    for (const line of lines) {
      if (line.t === "add") {
        out.added++;
        if (out.firstChangedLine === undefined && line.new !== undefined) out.firstChangedLine = line.new;
      } else if (line.t === "del") {
        out.removed++;
        if (out.firstChangedLine === undefined) out.firstChangedLine = nextNew;
      }
      if (line.new !== undefined) nextNew = line.new + 1;
    }
    const cost = lines.reduce((sum, line) => sum + line.text.length + 8, 0);
    if (omitted > 0 || cost > budget) {
      omitted++;
      continue;
    }
    budget -= cost;
    // The `diff` package numbers an empty side by the line it would occupy; unified diffs (and our view
    // model) use the line before it, so a new file's hunk starts at old line 0.
    out.hunks.push({
      oldStart: hunk.oldLines === 0 ? Math.max(0, hunk.oldStart - 1) : hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newLines === 0 ? Math.max(0, hunk.newStart - 1) : hunk.newStart,
      newLines: hunk.newLines,
      lines,
    } satisfies DiffHunkVM);
  }
  if (omitted > 0) {
    if (out.hunks.length === 0)
      return { ...base(target, isNew), opaque: "tooLarge", added: out.added, removed: out.removed };
    out.omittedHunks = omitted;
  }
  return out;
}

function convertLines(hunk: StructuredPatchHunk): DiffLineVM[] {
  let oldNo = hunk.oldStart;
  let newNo = hunk.newStart;
  // A new file's hunk starts at old line 0; its first real line is 1.
  if (hunk.oldLines === 0 && oldNo === 0) oldNo = 1;
  if (hunk.newLines === 0 && newNo === 0) newNo = 1;
  const lines: DiffLineVM[] = [];
  for (const raw of hunk.lines) {
    const mark = raw.charAt(0);
    const text = raw.slice(1);
    if (mark === "\\") continue; // "\ No newline at end of file"
    if (mark === "+") lines.push({ t: "add", text, new: newNo++ });
    else if (mark === "-") lines.push({ t: "del", text, old: oldNo++ });
    else lines.push({ t: "ctx", text, old: oldNo++, new: newNo++ });
  }
  return lines;
}

/**
 * Header detail for a diff, for example `+12 −3`: numbers only. An opaque diff (binary, too large) has none; the
 * webview names it from `DiffVM.opaque` in the user's language.
 */
export function diffMeta(diff: DiffVM): string {
  if (diff.added === 0 && diff.removed === 0) return "";
  if (diff.removed === 0) return `+${diff.added}`;
  return `+${diff.added} −${diff.removed}`;
}

/**
 * Approval summary: the same numbers as `diffMeta`. The webview adds the localized hunk count from the diff itself
 * (`+12 −3 · 2 hunks`), so no English reaches a Japanese UI.
 */
export function diffSummary(diff: DiffVM): string {
  return diffMeta(diff);
}

/**
 * Applies `edits` (oldText → newText, first occurrence each, in order) to `content`. Edits whose `oldText`
 * is empty or not found are skipped. Used only for provisional previews; the bridge computes the real result.
 */
export function applyEditsLoosely(content: string, edits: readonly { oldText?: unknown; newText?: unknown }[]): string {
  let out = content;
  for (const edit of edits) {
    if (typeof edit.oldText !== "string" || typeof edit.newText !== "string" || edit.oldText === "") continue;
    const at = out.indexOf(edit.oldText);
    if (at === -1) continue;
    out = out.slice(0, at) + edit.newText + out.slice(at + edit.oldText.length);
  }
  return out;
}
