// Markdown lexing for the streaming renderer (design §5).
//
//   text ──► lexIncremental(prev, text) ──► top-level block tokens (+ link reference map and its hash)
//
// While a message streams, its text only grows. Every block before the last one is final once a later block has
// started, so only the source from the start of the last block is lexed again; the earlier tokens are reused as they
// are (same objects, same `raw`), which is what lets the per-block memo skip them. A new or changed link reference
// definition can change how earlier blocks resolve `[text][ref]`, so it forces a full lex (and a new `refHash`, which
// is part of every block's memo key).
//
// The tokens are plain marked tokens. `renderTokens` (./render) turns them into React elements; nothing here produces
// HTML.

import { type Links, Marked, type Token, type TokenizerExtension, type TokensList } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";

/** A math token produced by the extensions below (`$…$`, `\(…\)` inline; `$$…$$`, `\[…\]` display). */
export interface MathToken {
  type: "math";
  raw: string;
  text: string;
  display: boolean;
}

/** `$` followed by a number and a space is a price ("$5 each"), never the start of math. */
const PRICE = /^\$\d[\d.,]*\s/;
/** Inline `$$…$$` (display style inside a line). */
const INLINE_DISPLAY = /^\$\$(?!\$)((?:\\[\s\S]|[^\\$])+?)\$\$(?!\$)/;
/** Inline `$…$`: no space after the opening or before the closing `$`, no digit right after the closing `$`. */
const INLINE_DOLLAR = /^\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<![\s\\])\$(?![\d$])/;
const INLINE_PAREN = /^\\\(((?:[^\\\n]|\\(?!\)))+?)\\\)/;
const BLOCK_DOLLAR = /^ {0,3}\$\$((?:\\[\s\S]|[^\\$]|\$(?!\$))+?)\$\$[ \t]*(?:\n+|$)/;
const BLOCK_BRACKET = /^ {0,3}\\\[([\s\S]+?)\\\][ \t]*(?:\n+|$)/;

const inlineMath: TokenizerExtension = {
  name: "math",
  level: "inline",
  start(src) {
    const index = src.search(/\$|\\\(/);
    return index < 0 ? undefined : index;
  },
  tokenizer(src) {
    if (src.startsWith("\\(")) {
      const match = INLINE_PAREN.exec(src);
      return match ? { type: "math", raw: match[0], text: (match[1] ?? "").trim(), display: false } : undefined;
    }
    if (!src.startsWith("$") || PRICE.test(src)) return undefined;
    const display = INLINE_DISPLAY.exec(src);
    if (display) return { type: "math", raw: display[0], text: (display[1] ?? "").trim(), display: true };
    const match = INLINE_DOLLAR.exec(src);
    return match ? { type: "math", raw: match[0], text: match[1] ?? "", display: false } : undefined;
  },
};

const blockMath: TokenizerExtension = {
  name: "mathBlock",
  level: "block",
  start(src) {
    const index = src.search(/^ {0,3}(?:\$\$|\\\[)/m);
    return index < 0 ? undefined : index;
  },
  tokenizer(src) {
    const match = BLOCK_DOLLAR.exec(src) ?? BLOCK_BRACKET.exec(src);
    if (!match) return undefined;
    return { type: "math", raw: match[0], text: (match[1] ?? "").trim(), display: true };
  },
};

// `breaks`: a single newline is a line break, as in other chat UIs. Models put one item per line ("1\n2\n3") and
// rarely wrap paragraphs; without it the lines run together, and Japanese gets a stray space at each one (live
// test, 2026-12-03).
const marked = new Marked({ gfm: true, breaks: true });
marked.use(markedCjkFriendly(), { extensions: [blockMath, inlineMath] });

/** Lexes `text` into top-level block tokens. `links` pre-seeds the reference map (defined earlier in the document). */
export function lexMarkdown(text: string, links?: Links): TokensList {
  const lexer = new marked.Lexer(marked.defaults);
  if (links) Object.assign(lexer.tokens.links, links);
  return lexer.lex(text);
}

/** Line endings as marked sees them, so that the `raw` of the tokens concatenates back to the source. */
export function normalizeNewlines(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export interface LexState {
  /** The normalized source. */
  text: string;
  /** Top-level block tokens; their `raw` values concatenate to `text`. */
  tokens: Token[];
  /** Link reference definitions of the whole document. */
  links: Links;
  /** Hash of `links`: part of every block's memo key, since a definition changes how earlier blocks render. */
  refHash: string;
}

/** FNV-1a over a string, as 8 hex digits. */
export function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function linksHash(links: Links): string {
  const keys = Object.keys(links);
  if (keys.length === 0) return "";
  keys.sort();
  return hashString(JSON.stringify(keys.map((key) => [key, links[key]?.href ?? "", links[key]?.title ?? ""])));
}

function sameLinks(a: Links, b: Links): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => b[key] !== undefined && b[key]?.href === a[key]?.href && b[key]?.title === a[key]?.title);
}

function fullLex(text: string): LexState {
  const tokens = lexMarkdown(text);
  const links = { ...tokens.links };
  return { text, tokens: [...tokens], links, refHash: linksHash(links) };
}

/** Link definitions made by `def` tokens among `tokens` (first definition wins, as in marked). */
function definedLinks(tokens: readonly Token[]): Links {
  const links: Links = {};
  for (const token of tokens) {
    if (token.type !== "def") continue;
    const tag = String((token as { tag?: unknown }).tag ?? "");
    if (tag && links[tag] === undefined) {
      links[tag] = { href: String(token.href ?? ""), title: (token.title as string | null | undefined) ?? null };
    }
  }
  return links;
}

/**
 * Lexes `text`, reusing `prev` when `text` extends it: tokens before the last block of `prev` are kept (same
 * objects) and only the rest is lexed again. The result always equals a full lex of `text`.
 */
export function lexIncremental(prev: LexState | null, input: string): LexState {
  const text = normalizeNewlines(input);
  if (prev && prev.text === text) return prev;
  if (!prev || prev.tokens.length < 2 || !text.startsWith(prev.text)) return fullLex(text);

  // Restart at the last block that is not trailing blank space.
  let restart = prev.tokens.length - 1;
  while (restart > 0 && prev.tokens[restart]?.type === "space") restart--;
  if (restart === 0) return fullLex(text);
  const kept = prev.tokens.slice(0, restart);
  let offset = 0;
  for (const token of kept) offset += token.raw.length;
  if (offset > prev.text.length) return fullLex(text);

  const seed = definedLinks(kept);
  const tail = lexMarkdown(text.slice(offset), seed);
  const links = { ...tail.links };
  // A definition that appeared or changed in the tail may be used above it: lex everything again.
  if (!sameLinks(links, prev.links)) return fullLex(text);
  return { text, tokens: [...kept, ...tail], links: prev.links, refHash: prev.refHash };
}

/** Lexes the growing last block of a streaming message (after `remend` closed its open syntax). */
export function lexTail(source: string, links: Links): Token[] {
  return [...lexMarkdown(source, links)];
}

/**
 * A fenced code block whose closing fence has not arrived yet. Only the last block of a streaming message can be
 * one: marked extends an unclosed fence to the end of the document.
 */
export function isOpenFence(token: Token): boolean {
  if (token.type !== "code" || token.codeBlockStyle === "indented") return false;
  const raw = token.raw.replace(/\n+$/, "");
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
  if (!open?.[1]) return false;
  const lines = raw.split("\n");
  if (lines.length < 2) return true;
  const last = (lines[lines.length - 1] ?? "").trim();
  const fence = open[1];
  const fenceChar = fence.charAt(0);
  return !(last.length >= fence.length && [...last].every((ch) => ch === fenceChar));
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  middot: "·",
  bull: "•",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  le: "≤",
  ge: "≥",
  ne: "≠",
  asymp: "≈",
  infin: "∞",
  sect: "§",
  para: "¶",
  euro: "€",
  yen: "¥",
  pound: "£",
  cent: "¢",
};

/**
 * Decodes the character references marked leaves in text tokens and link destinations (`&amp;` → `&`).
 * React escapes whatever we render, so the decoded text is shown literally. Unknown names are kept as written.
 */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi, (whole, name: string) => {
    if (name.charAt(0) === "#") {
      const code = name.charAt(1).toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}
