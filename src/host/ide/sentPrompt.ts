// The inverse of `expandPrompt` (./prompt.ts): splits a sent message back into what the user typed and the chips
// that were expanded after it, so that a user row rebuilt from the session file (which stores only the expanded
// text) looks like the live one. Pure. The row's `sentText` keeps the exact text either way.
//
// The format is: the typed text, a blank line, then blocks separated by blank lines (consecutive path references
// share one block, one per line):
//
//   @src/auth.ts  @src/auth.ts#L10-L24  @src/lib/  @"my dir/a.ts"     file and folder references
//   @src/auth.ts#L10-L24 + fenced block [+ truncation line]           selection
//   Problems in @src/auth.ts: / Problems: + "- …" lines [+ truncation]  problems
//   Terminal selection (zsh): + ```text fenced block                   terminal
//
// Only a tail made entirely of such blocks is taken apart, at the earliest blank line where that holds and after
// non-empty typed text. Anything else (no blank line, a paragraph of prose among the blocks) stays text.

import path from "node:path";
import { estimateTokens, TRUNCATION_MARKER_PREFIX } from "@shared/budget";
import type { AttachmentVM } from "@shared/protocol/viewmodel";
import { attachmentVM, type TrayPayload } from "./chips";
import { baseName, type LineRange, splitRange } from "./paths";

/** One expanded chip, with paths as they were written (relative to the session's directory, or absolute). */
export type SentChip = { raw: string } & (
  | { kind: "file"; display: string; range?: LineRange }
  | { kind: "folder"; display: string }
  | { kind: "selection"; display: string; range: LineRange; text: string; languageId?: string }
  /** `display` absent: problems of several files (`files`). `total` counts the listed and the unlisted ones. */
  | { kind: "diagnostics"; display?: string; files: string[]; total: number }
  | { kind: "terminal"; name?: string; text: string }
);

export interface SentPrompt {
  /** What the user typed. */
  typed: string;
  /** The chips, in the order they were expanded. */
  chips: SentChip[];
}

interface Reference {
  display: string;
  range?: LineRange;
  folder: boolean;
}

const QUOTED = /^@"([^"\n]+)"(#L\d+(?:-L\d+)?)?$/;
const UNQUOTED = /^@([^\s"]+)$/;
const FENCE = /^(`{3,})([\w+#.-]*)$/;
const PROBLEMS = /^Problems(?: in (@.+))?:$/;
const TERMINAL = /^Terminal selection(?: \((.*)\))?:$/;
const PROBLEM_FILE = /^- (@(?:"[^"\n]+"|[^\s"]+))\s/;
const MORE_PROBLEMS = /^- \((\d+) more not listed\)$/;

/** `@path`, `@path#L1-L2`, `@dir/` or `@"quoted path"#L3` as a whole line. */
function parseReference(line: string): Reference | undefined {
  let body: string;
  let suffix = "";
  const quoted = QUOTED.exec(line);
  if (quoted) {
    body = quoted[1] ?? "";
    suffix = quoted[2] ?? "";
  } else {
    const plain = UNQUOTED.exec(line);
    if (!plain) return undefined;
    body = plain[1] ?? "";
  }
  const split = splitRange(body + suffix);
  if (split.path === "" || (suffix !== "" && !split.range)) return undefined;
  const folder = split.path.endsWith("/") && !split.range;
  const display = folder ? split.path.replace(/\/+$/, "") || "/" : split.path;
  return split.range ? { display, range: split.range, folder } : { display, folder };
}

function isMarker(line: string | undefined): boolean {
  return line?.startsWith(TRUNCATION_MARKER_PREFIX) === true && line.endsWith("]");
}

/** The fenced block opening at `open`: its language, content and the index after the closing fence. */
function fencedAt(
  lines: readonly string[],
  open: number,
): { language: string; content: string; next: number } | undefined {
  const fence = FENCE.exec(lines[open] ?? "");
  if (!fence) return undefined;
  const marker = fence[1] ?? "";
  for (let close = open + 1; close < lines.length; close++) {
    if (lines[close] !== marker) continue;
    return { language: fence[2] ?? "", content: lines.slice(open + 1, close).join("\n"), next: close + 1 };
  }
  return undefined;
}

/** The block starting at line `i`: its chips and the index of the line after it. */
function blockAt(lines: readonly string[], i: number): { chips: SentChip[]; next: number } | undefined {
  const line = lines[i];
  if (line === undefined || line === "") return undefined;
  const raw = (next: number) => lines.slice(i, next).join("\n");

  const problems = PROBLEMS.exec(line);
  if (problems) {
    const ref = problems[1] === undefined ? undefined : parseReference(problems[1]);
    if (problems[1] !== undefined && (!ref || ref.range || ref.folder)) return undefined;
    let next = i + 1;
    let listed = 0;
    let more = 0;
    const files: string[] = [];
    while (lines[next]?.startsWith("- ")) {
      const item = lines[next] ?? "";
      const unlisted = MORE_PROBLEMS.exec(item);
      if (unlisted) more += Number(unlisted[1]);
      else {
        listed++;
        const file = PROBLEM_FILE.exec(item)?.[1];
        const fileRef = file === undefined ? undefined : parseReference(file);
        if (fileRef && !files.includes(fileRef.display)) files.push(fileRef.display);
      }
      next++;
    }
    if (isMarker(lines[next])) next++;
    else if (listed + more === 0) return undefined;
    const chip: SentChip = {
      kind: "diagnostics",
      files,
      total: listed + more,
      raw: raw(next),
      ...(ref ? { display: ref.display } : {}),
    };
    return { chips: [chip], next };
  }

  const terminal = TERMINAL.exec(line);
  if (terminal) {
    const block = fencedAt(lines, i + 1);
    if (block?.language !== "text") return undefined;
    const chip: SentChip = {
      kind: "terminal",
      text: block.content,
      raw: raw(block.next),
      ...(terminal[1] !== undefined ? { name: terminal[1] } : {}),
    };
    return { chips: [chip], next: block.next };
  }

  const ref = parseReference(line);
  if (!ref) return undefined;
  if (ref.range && FENCE.test(lines[i + 1] ?? "")) {
    const block = fencedAt(lines, i + 1);
    if (!block) return undefined;
    const next = isMarker(lines[block.next]) ? block.next + 1 : block.next;
    const chip: SentChip = {
      kind: "selection",
      display: ref.display,
      range: ref.range,
      text: block.content,
      raw: raw(next),
      ...(block.language !== "" ? { languageId: block.language } : {}),
    };
    return { chips: [chip], next };
  }
  // Path references, one per line, until a line that is not one.
  const chips: SentChip[] = [];
  let next = i;
  for (let current: Reference | undefined = ref; current; current = parseReference(lines[next] ?? "")) {
    if (current.range && FENCE.test(lines[next + 1] ?? "")) return undefined; // a selection without its blank line
    const text = lines[next] ?? "";
    if (current.folder) chips.push({ kind: "folder", display: current.display, raw: text });
    else if (current.range) chips.push({ kind: "file", display: current.display, range: current.range, raw: text });
    else chips.push({ kind: "file", display: current.display, raw: text });
    next++;
  }
  return { chips, next };
}

/** Splits a sent message into the typed text and the expanded chips; undefined when nothing was expanded. */
export function parseSentPrompt(message: string): SentPrompt | undefined {
  if (!message.includes("\n\n")) return undefined;
  const lines = message.split("\n");
  const memo = new Map<number, SentChip[] | null>();
  // Blocks from line `i` to the end, separated by single blank lines; null when the tail is not only blocks.
  const blocksFrom = (i: number): SentChip[] | null => {
    const known = memo.get(i);
    if (known !== undefined) return known;
    let result: SentChip[] | null = null;
    const block = blockAt(lines, i);
    if (block) {
      if (block.next === lines.length) result = block.chips;
      else if (lines[block.next] === "" && block.next + 1 < lines.length) {
        const rest = blocksFrom(block.next + 1);
        if (rest) result = [...block.chips, ...rest];
      }
    }
    memo.set(i, result);
    return result;
  };
  for (let blank = 1; blank < lines.length - 1; blank++) {
    if (lines[blank] !== "") continue;
    const typed = lines.slice(0, blank).join("\n");
    // The typed text was sent without trailing whitespace, and a message is never only chips.
    if (typed.trim() === "" || /\s$/.test(typed)) continue;
    const chips = blocksFrom(blank + 1);
    if (chips) return { typed, chips };
  }
  return undefined;
}

/** The chips of a sent message as the user row shows them (like the tray's, `on`). */
export function sentAttachments(idPrefix: string, chips: readonly SentChip[], cwd: string): AttachmentVM[] {
  return chips.map((chip, i) => {
    const id = `${idPrefix}${i + 1}`;
    const abs = (display: string) => path.resolve(cwd, display);
    let vm: AttachmentVM;
    switch (chip.kind) {
      case "file":
      case "folder":
      case "selection":
      case "terminal": {
        const payload: TrayPayload =
          chip.kind === "file"
            ? chip.range
              ? { kind: "file", abs: abs(chip.display), range: chip.range }
              : { kind: "file", abs: abs(chip.display) }
            : chip.kind === "folder"
              ? { kind: "folder", abs: abs(chip.display) }
              : chip.kind === "selection"
                ? {
                    kind: "selection",
                    abs: abs(chip.display),
                    range: chip.range,
                    text: chip.text,
                    ...(chip.languageId ? { languageId: chip.languageId } : {}),
                  }
                : { kind: "terminal", text: chip.text, ...(chip.name !== undefined ? { name: chip.name } : {}) };
        vm = attachmentVM(id, payload, "on", "user", cwd);
        break;
      }
      case "diagnostics":
        vm = {
          id,
          kind: "diagnostics",
          label: `${baseName(chip.display ?? cwd)} (${chip.total})`,
          detail: chip.display ?? `${chip.files.slice(0, 3).join(", ")}${chip.files.length > 3 ? ", …" : ""}`,
          state: "on",
          origin: "user",
          inline: true,
        };
        if (chip.display !== undefined) vm.path = chip.display;
        break;
    }
    // What was actually sent (pasted content may have been cut to the budget).
    vm.estTokens = estimateTokens(chip.raw);
    return vm;
  });
}
