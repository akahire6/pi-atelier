// Pure functions over the composer's draft text: highlighting, popup triggers, what a submission means,
// insertions. No DOM, no React: everything here is unit-tested in text.test.ts.
//
// Syntax (Pi's own editor uses the same prefixes):
//   @path, @path#L10-L24, @"path with spaces"   a file reference; Pi Atelier also offers it as a tray chip
//   /name args                                  a slash command, only as the first token of the message
//   !cmd  /  !!cmd                              a shell command run as the user; `!!` keeps the output out of the context
//
// Japanese IMEs type full-width `＠`, `／` and `！` while they are on. The popups open for `＠` and `／` too (picking an
// item writes the ASCII form), and a leading `！` / `！！` is a shell command like `!` / `!!`.

import type { SlashCommandVM } from "@shared/protocol/viewmodel";

// ---------------------------------------------------------------------------------------------
// Highlighting
// ---------------------------------------------------------------------------------------------

export type SegmentKind = "mention" | "command" | "shell";

export interface Segment {
  text: string;
  /** Offset of the segment in the draft. */
  start: number;
  kind?: SegmentKind;
}

/**
 * Characters that may directly precede an `@` that starts a reference. Anything else that is an ASCII word or email
 * character (`user@example.com`) does not start one; CJK text does (`この@src/a.ts`), since Japanese has no spaces.
 */
const NOT_BEFORE_MENTION = /[A-Za-z0-9._%+\-@]/;

/** Characters that end an unquoted reference: whitespace, `@`, quotes, and CJK punctuation / brackets. */
const MENTION_BODY = /[^\s@＠"'`、。，．・：；！？「」『』（）［］｛｝〈〉《》【】〔〕]/u;

/** ASCII punctuation that usually belongs to the sentence, not the path (`see @a.ts, then`). */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/;

function mentionStartOk(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text[at - 1] ?? "";
  return !NOT_BEFORE_MENTION.test(before);
}

/** The reference that starts at `at` (which holds `@`), or null. `end` is exclusive. */
export function mentionAt(text: string, at: number): { start: number; end: number } | null {
  if (text[at] !== "@" || !mentionStartOk(text, at)) return null;
  if (text[at + 1] === '"') {
    const close = text.indexOf('"', at + 2);
    if (close === -1 || text.slice(at + 2, close).includes("\n") || close === at + 2) return null;
    let end = close + 1;
    const range = /^#L\d+(?:-L?\d+)?/.exec(text.slice(end));
    if (range) end += range[0].length;
    return { start: at, end };
  }
  let end = at + 1;
  while (end < text.length && MENTION_BODY.test(text[end] ?? "")) end++;
  const body = text.slice(at + 1, end);
  const trimmed = body.replace(TRAILING_PUNCTUATION, "");
  if (trimmed.length === 0) return null;
  return { start: at, end: at + 1 + trimmed.length };
}

/** Every reference in the text, in order. */
export function findMentions(text: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let index = text.indexOf("@");
  while (index !== -1) {
    const mention = mentionAt(text, index);
    if (mention) {
      out.push(mention);
      index = text.indexOf("@", mention.end);
    } else {
      index = text.indexOf("@", index + 1);
    }
  }
  return out;
}

/** The leading `/command` token (offsets into `text`), when the message starts with one. */
export function leadingCommand(text: string): { start: number; end: number; name: string } | null {
  const match = /^(\s*)\/([\w:.-]+)(?=\s|$)/u.exec(text);
  if (!match?.[2]) return null;
  const start = match[1]?.length ?? 0;
  return { start, end: start + 1 + match[2].length, name: match[2] };
}

/** The leading `!` or `!!` (offsets into `text`; full-width `！` counts too). */
export function leadingShell(text: string): { start: number; end: number; excluded: boolean } | null {
  const match = /^(\s*)([!！][!！]?)/u.exec(text);
  if (!match?.[2]) return null;
  const start = match[1]?.length ?? 0;
  return { start, end: start + match[2].length, excluded: match[2].length === 2 };
}

/** Splits the draft into plain text and highlighted tokens, for the underlay behind the textarea. */
export function segmentDraft(text: string): Segment[] {
  const tokens: Array<{ start: number; end: number; kind: SegmentKind }> = [];
  const shell = leadingShell(text);
  const command = shell ? null : leadingCommand(text);
  if (shell) tokens.push({ ...shell, kind: "shell" });
  if (command) tokens.push({ start: command.start, end: command.end, kind: "command" });
  // A shell command's text is not a message: `@` there is shell syntax, not a reference.
  if (!shell) {
    for (const mention of findMentions(text)) {
      if (command && mention.start < command.end) continue;
      tokens.push({ ...mention, kind: "mention" });
    }
  }
  const out: Segment[] = [];
  let last = 0;
  for (const token of tokens) {
    if (token.start > last) out.push({ text: text.slice(last, token.start), start: last });
    out.push({ text: text.slice(token.start, token.end), start: token.start, kind: token.kind });
    last = token.end;
  }
  if (last < text.length) out.push({ text: text.slice(last), start: last });
  return out;
}

/** Splits segments so that a segment boundary falls exactly at `offset` (where the popup anchor goes). */
export function splitSegmentsAt(segments: readonly Segment[], offset: number): { before: Segment[]; after: Segment[] } {
  const before: Segment[] = [];
  const after: Segment[] = [];
  for (const segment of segments) {
    const end = segment.start + segment.text.length;
    if (end <= offset) before.push(segment);
    else if (segment.start >= offset) after.push(segment);
    else {
      const cut = offset - segment.start;
      before.push({ ...segment, text: segment.text.slice(0, cut) });
      after.push({ ...segment, text: segment.text.slice(cut), start: offset });
    }
  }
  return { before, after };
}

// ---------------------------------------------------------------------------------------------
// Popup triggers
// ---------------------------------------------------------------------------------------------

export interface Trigger {
  kind: "mention" | "slash";
  /** Offset of the `@` or `/`. */
  start: number;
  /** End of the token being typed (the caret). */
  end: number;
  /** Text after the trigger character, up to the caret. */
  query: string;
}

/**
 * The popup the caret is in, if any: a `/` command being typed as the first token, or an `@` reference being typed.
 * `atomic` lists references that were inserted whole (from the popup or the editor): no popup for those.
 */
export function findTrigger(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  atomic?: ReadonlySet<string>,
): Trigger | null {
  if (selectionStart !== selectionEnd) return null;
  const caret = selectionStart;
  const head = text.slice(0, caret);

  const slash = /^[/／]([\w:.-]*)$/u.exec(head);
  if (slash) return { kind: "slash", start: 0, end: caret, query: slash[1] ?? "" };

  // Walk back over the token being typed.
  let at = caret - 1;
  while (at >= 0) {
    const ch = text[at] ?? "";
    if (ch === "@" || ch === "＠") break;
    if (!MENTION_BODY.test(ch)) return null;
    at--;
  }
  if (at < 0 || !mentionStartOk(text, at)) return null;
  const query = text.slice(at + 1, caret);
  // A line range is being typed by hand: the path is done.
  if (query.includes("#")) return null;
  // The caret is inside a reference that continues after it: not typing a new one.
  if (caret < text.length && MENTION_BODY.test(text[caret] ?? "")) return null;
  if (atomic?.has(text.slice(at, caret))) return null;
  return { kind: "mention", start: at, end: caret, query };
}

// ---------------------------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------------------------

export type Submission =
  | { kind: "empty" }
  | { kind: "bash"; command: string; excludeFromContext: boolean }
  | { kind: "command"; name: string; args: string; text: string }
  | { kind: "text"; text: string };

/** What sending this draft means (Pi trims the text and checks the prefixes the same way). */
export function classifyDraft(draft: string): Submission {
  const text = draft.trim();
  if (text === "") return { kind: "empty" };
  const shell = leadingShell(text);
  if (shell) {
    const command = text.slice(shell.end).trim();
    return command === "" ? { kind: "empty" } : { kind: "bash", command, excludeFromContext: shell.excluded };
  }
  const command = leadingCommand(text);
  if (command) return { kind: "command", name: command.name, args: text.slice(command.end).trim(), text };
  return { kind: "text", text };
}

// ---------------------------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------------------------

export interface DraftEdit {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

function caretAt(text: string, caret: number): DraftEdit {
  return { text, selectionStart: caret, selectionEnd: caret };
}

/** Replaces `[start, end)` with `insert` and puts the caret after it. */
export function replaceRange(text: string, start: number, end: number, insert: string): DraftEdit {
  return caretAt(text.slice(0, start) + insert + text.slice(end), start + insert.length);
}

/**
 * Inserts `insert` at the selection (replacing it), adding a space on either side when it would otherwise run into
 * the neighboring text. Used for `insertText` from the editor (`@src/a.ts#L10-L24`).
 */
export function insertWithSpacing(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  insert: string,
): DraftEdit {
  const start = Math.max(0, Math.min(selectionStart, text.length));
  const end = Math.max(start, Math.min(selectionEnd, text.length));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lead = before.length > 0 && !/\s$/.test(before) && !/^\s/.test(insert) ? " " : "";
  const trail = after.length === 0 || !/^\s/.test(after) ? (/\s$/.test(insert) ? "" : " ") : "";
  const inserted = lead + insert + trail;
  return caretAt(before + inserted + after, start + inserted.length);
}

/**
 * `@path`, quoted when the unquoted form would not read back whole (`mentionAt`): a character that ends a reference
 * (whitespace, `@`, quotes, CJK punctuation such as `・` or `（`), or trailing punctuation that is left to the sentence
 * (`out(1)`). Same rule as the host's `referenceText` (src/host/ide/paths.ts).
 */
export function mentionText(path: string): string {
  const quote =
    path === "" || TRAILING_PUNCTUATION.test(path) || Array.from(path).some((char) => !MENTION_BODY.test(char));
  return quote ? `@"${path.replace(/"/g, "")}"` : `@${path}`;
}

/**
 * Backspace at the end of a reference removes the whole reference (design §9) when it is atomic: inserted whole, or
 * carrying a line range. Returns the edit, or null to let the textarea handle the key.
 */
export function deleteReferenceBefore(text: string, caret: number, atomic: ReadonlySet<string>): DraftEdit | null {
  if (caret === 0) return null;
  for (const mention of findMentions(text.slice(0, caret))) {
    if (mention.end !== caret) continue;
    const token = text.slice(mention.start, mention.end);
    if (!atomic.has(token) && !/#L\d/.test(token)) return null;
    return replaceRange(text, mention.start, mention.end, "");
  }
  return null;
}

/** The end of the first token (for replacing `/comm|and` as a whole when a command is picked). */
export function firstTokenEnd(text: string): number {
  const match = /^\S*/.exec(text);
  return match?.[0].length ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------------------------

/** Commands matching what was typed after `/`: name prefix matches first, then substring matches; order kept. */
export function rankCommands(commands: readonly SlashCommandVM[], query: string): SlashCommandVM[] {
  const q = query.toLowerCase();
  if (q === "") return [...commands];
  const prefix: SlashCommandVM[] = [];
  const contains: SlashCommandVM[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) prefix.push(command);
    else if (name.includes(q) || command.description?.toLowerCase().includes(q)) contains.push(command);
  }
  return [...prefix, ...contains];
}

/** True when the command needs an argument before it can run (`<name>`; `[optional]` does not). */
export function needsArgument(command: SlashCommandVM): boolean {
  return command.argHint !== undefined && /^\s*</.test(command.argHint);
}
