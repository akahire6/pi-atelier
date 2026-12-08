// How the approval card shows a shell command so that nothing in it goes unseen (security audit, approval #10): a
// run of blank lines cannot push a later command out of the box, and the number of simple commands is stated.

import { splitBashCommand } from "@shared/approval";

export type CommandPart =
  /** Text shown as is (it may span several lines). */
  | { t: "text"; text: string }
  /** A run of blank lines (two or more), shown as one marker line. */
  | { t: "blank"; lines: number };

/** Lines that hold nothing bash reads: spaces and tabs only. */
const BLANK_LINE = /^[ \t]*$/;

/**
 * Splits a command into text and runs of two or more blank lines. Joining the text parts with the runs' newlines
 * gives the command back; the card shows a run as a single marker ("5 empty lines").
 */
export function commandParts(command: string): CommandPart[] {
  const lines = command.split("\n");
  const parts: CommandPart[] = [];
  let text: string[] = [];
  let i = 0;
  const flush = () => {
    if (text.length > 0) parts.push({ t: "text", text: text.join("\n") });
    text = [];
  };
  while (i < lines.length) {
    let end = i;
    while (end < lines.length && BLANK_LINE.test(lines[end] ?? "")) end++;
    // Blank lines inside the command (not a trailing newline's empty last line).
    if (end - i >= 2 && end < lines.length) {
      flush();
      parts.push({ t: "blank", lines: end - i });
      i = end;
      continue;
    }
    text.push(lines[i] ?? "");
    i++;
  }
  flush();
  return parts;
}

/** The number of simple commands (`a && b | c` is three), as the approval policy splits them. */
export function simpleCommandCount(command: string): number {
  return splitBashCommand(command).segments.length;
}
