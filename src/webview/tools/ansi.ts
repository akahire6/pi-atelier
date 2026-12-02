// ANSI terminal text → lines of styled segments, for bash output and live tails.
//
// `anser` parses SGR codes; colors become class names that map onto the `--pia-ansi-*` tokens (which follow the
// user's `terminal.ansi*` theme colors). 256-color indexes above 15 and true colors become inline `rgb()` styles
// (style-src allows inline styles). Other control sequences are removed for display; the raw views keep them.

import Anser from "anser";
// The classes produced here are defined next to them, so every consumer of `parseAnsi` gets the colors.
import "./terminal.css";

export interface AnsiStyle {
  color?: string;
  backgroundColor?: string;
}

export interface AnsiSegment {
  text: string;
  /** Space-separated class names: `pia-ansi-fg-red`, `pia-ansi-bg-bright-blue`, `pia-ansi-bold`, … */
  cls?: string;
  style?: AnsiStyle;
}

export type AnsiLine = AnsiSegment[];

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

/** OSC sequences (window titles, OSC 8 hyperlinks): ESC ] … BEL or ESC ] … ESC \ */
const OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
/** SGR sequences: kept from overwritten text so colors carry over a carriage return. */
const SGR = new RegExp(`${ESC}\\[[0-9;:]*m`, "g");

const NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** `ansi-red` → `red`, `ansi-bright-red` → `bright-red`, `ansi-palette-9` → `bright-red`; else undefined. */
function namedColor(value: string): string | undefined {
  if (value.startsWith("ansi-palette-")) {
    const index = Number(value.slice("ansi-palette-".length));
    if (!Number.isInteger(index) || index < 0 || index > 15) return undefined;
    const name = NAMES[index % 8];
    return index < 8 ? name : `bright-${name}`;
  }
  const name = value.startsWith("ansi-") ? value.slice("ansi-".length) : value;
  const base = name.startsWith("bright-") ? name.slice("bright-".length) : name;
  return (NAMES as readonly string[]).includes(base) ? name : undefined;
}

/** RGB of a 256-color palette index from 16 to 255 (6×6×6 cube, then the gray ramp). */
export function paletteRgb(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 16 || index > 255) return undefined;
  if (index >= 232) {
    const gray = 8 + (index - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  const i = index - 16;
  const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${level(Math.floor(i / 36))}, ${level(Math.floor(i / 6) % 6)}, ${level(i % 6)})`;
}

function colorOf(
  value: string | null,
  truecolor: string | null,
  layer: "fg" | "bg",
): { cls?: string; css?: string } | undefined {
  if (!value) return undefined;
  if (value === "ansi-truecolor") return truecolor ? { css: `rgb(${truecolor})` } : undefined;
  const named = namedColor(value);
  if (named) return { cls: `pia-ansi-${layer}-${named}` };
  if (value.startsWith("ansi-palette-")) {
    const css = paletteRgb(Number(value.slice("ansi-palette-".length)));
    return css ? { css } : undefined;
  }
  return undefined;
}

/**
 * Applies carriage returns the way a terminal shows them for the common case (progress bars rewriting a line):
 * within each line only the text after the last `\r` stays visible. Color codes from the overwritten part are
 * kept so the color state is unchanged. `\r\n` is a plain line break.
 */
export function applyCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      const cut = trimmed.lastIndexOf("\r");
      if (cut < 0) return trimmed;
      const overwritten = trimmed.slice(0, cut);
      return (overwritten.match(SGR) ?? []).join("") + trimmed.slice(cut + 1);
    })
    .join("\n");
}

/** Parses terminal output into lines of styled segments. A trailing newline does not produce an empty last line. */
export function parseAnsi(text: string): AnsiLine[] {
  const cleaned = applyCarriageReturns(text.replace(OSC, ""));
  const entries = Anser.ansiToJson(cleaned, { use_classes: true, remove_empty: true });
  const lines: AnsiLine[] = [[]];
  for (const entry of entries) {
    const classes: string[] = [];
    const style: AnsiStyle = {};
    const fg = colorOf(entry.fg, entry.fg_truecolor, "fg");
    const bg = colorOf(entry.bg, entry.bg_truecolor, "bg");
    if (fg?.cls) classes.push(fg.cls);
    if (fg?.css) style.color = fg.css;
    if (bg?.cls) classes.push(bg.cls);
    if (bg?.css) style.backgroundColor = bg.css;
    for (const decoration of entry.decorations ?? []) {
      if (decoration !== "blink") classes.push(`pia-ansi-${decoration}`);
    }
    const parts = entry.content.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part === "") return;
      const segment: AnsiSegment = { text: part };
      if (classes.length > 0) segment.cls = classes.join(" ");
      if (style.color || style.backgroundColor) segment.style = { ...style };
      lines[lines.length - 1]?.push(segment);
    });
  }
  if (lines.length > 1 && lines[lines.length - 1]?.length === 0) lines.pop();
  return lines;
}

/** The text without any escape sequences (for copying what is shown, and for tests). */
export function stripAnsi(text: string): string {
  return parseAnsi(text)
    .map((line) => line.map((segment) => segment.text).join(""))
    .join("\n");
}
