// HTML → Markdown extraction for `web_fetch`. Built as `web-extract.mjs`, which the web extension runs in a
// `worker_threads` Worker for each HTML page (extractor.ts): a hostile page can make the parsers take seconds,
// and the worker is terminated on timeout or abort instead of freezing Pi. Chat startup does not pay for
// linkedom, Readability and Turndown either.
//
// Pipeline: the input is capped (`MAX_EXTRACT_HTML_CHARS`) and elements nested deeper than
// `MAX_NESTING_DEPTH` lose their tags (`flattenDeepNesting`; their text stays) BEFORE anything is parsed, since
// linkedom and Readability slow down sharply with depth → linkedom parses the page → Readability keeps the main
// content (falls back to the body without navigation, header, footer and asides) → Turndown writes Markdown.
// Images are dropped (they cost tokens and a text model cannot see them); relative links are made absolute
// against the page URL.

import { parentPort, workerData } from "node:worker_threads";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type TurndownService from "turndown";
// The browser build has no bundled DOM parser; we pass linkedom nodes, never strings (see turndown-browser.d.ts).
import Turndown from "turndown/lib/turndown.browser.es.js";
import { type ExtractReply, isExtractJob } from "./extractProtocol";

export interface ExtractedPage {
  title?: string;
  markdown: string;
}

/** Characters of HTML that are parsed; the rest of a larger page is dropped before parsing. */
export const MAX_EXTRACT_HTML_CHARS = 2_000_000;
/** Deepest element nesting that keeps its tags (see `flattenDeepNesting`). */
export const MAX_NESTING_DEPTH = 128;

const NEVER_CONTENT = [
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "svg",
  "canvas",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "object",
  "embed",
  "video",
  "audio",
  "picture",
  "source",
  "link",
  "meta",
];
const BOILERPLATE = ["nav", "header", "footer", "aside"];

/** Readability's result is ignored below this many characters of text; the body is used instead. */
const MIN_ARTICLE_CHARS = 140;

type TurndownInput = Parameters<TurndownService["turndown"]>[0];
type ReadabilityDocument = ConstructorParameters<typeof Readability>[0];

// linkedom's DOM types are close to, but not exactly, the browser's. These are the few members used here.
interface ElementLike {
  nodeName: string;
  textContent: string | null;
  getAttribute(name: string): string | null;
  remove(): void;
  querySelectorAll(selector: string): Iterable<ElementLike>;
}

function absolute(href: string, base: string): string | undefined {
  try {
    const url = new URL(href, base);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function createTurndown(pageUrl: string): TurndownService {
  const service = new Turndown({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
    hr: "---",
  });
  service.remove(NEVER_CONTENT as TurndownService.TagName[]);
  service.addRule("dropImages", { filter: ["img"], replacement: () => "" });
  service.addRule("absoluteLinks", {
    filter: (node) => node.nodeName === "A" && Boolean((node as unknown as ElementLike).getAttribute("href")),
    replacement: (content, node) => {
      const text = content.trim();
      const href = (node as unknown as ElementLike).getAttribute("href") ?? "";
      if (text === "") return "";
      if (href.startsWith("#")) return text;
      const target = absolute(href, pageUrl);
      return target ? `[${text}](${target})` : text;
    },
  });
  return service;
}

/** Trailing spaces off, runs of spaces outside code fences collapsed, at most one blank line in a row. */
function tidy(markdown: string): string {
  let inFence = false;
  const lines = markdown.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const trimmed = line.replace(/[ \t]+$/, "");
    return inFence ? trimmed : trimmed.replace(/(\S) {2,}(?=\S)/g, "$1 ");
  });
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type ParsedDocument = { title?: string; body: ElementLike | null } & ElementLike;

function parse(html: string): { document: ParsedDocument } {
  // linkedom needs an <html> element; a fragment or an empty string has none.
  const source = /<html[\s>]/i.test(html) ? html : `<!doctype html><html><head></head><body>${html}</body></html>`;
  return parseHTML(source) as unknown as { document: ParsedDocument };
}

function titleOf(document: ParsedDocument): string | undefined {
  try {
    return document.title?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function stripAll(root: ElementLike, selectors: readonly string[]): void {
  for (const element of [...root.querySelectorAll(selectors.join(","))]) element.remove();
}

// ---------------------------------------------------------------------------------------------------------
// Nesting cap (a linear scan of the raw text, before any parser sees it)
// ---------------------------------------------------------------------------------------------------------

/** Never have children. */
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "basefont",
  "bgsound",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "image",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
/** End tag may be left out, so they are closed implicitly; not counted (an unclosed list would look deep). */
const OPTIONAL_END_ELEMENTS = new Set([
  "body",
  "caption",
  "colgroup",
  "dd",
  "dt",
  "head",
  "html",
  "li",
  "optgroup",
  "option",
  "p",
  "rb",
  "rp",
  "rt",
  "rtc",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
]);
/** Their content is text up to the matching end tag. */
const RAW_TEXT_ELEMENTS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);

const TAG_NAME = /[A-Za-z][A-Za-z0-9:-]*/y;

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

/** Index just after the `>` that ends a tag whose attributes start at `from`, or -1. Quoted values may hold `>`. */
function tagEnd(html: string, from: number): number {
  let i = from;
  while (i < html.length) {
    const code = html.charCodeAt(i);
    if (code === 62) return i + 1; // >
    if (code === 61) {
      // = : a value follows; a quoted one may contain ">".
      i++;
      while (i < html.length && isSpace(html.charCodeAt(i))) i++;
      const quote = html.charCodeAt(i);
      if (quote === 34 || quote === 39) {
        const close = html.indexOf(quote === 34 ? '"' : "'", i + 1);
        if (close < 0) return -1;
        i = close + 1;
      }
      continue;
    }
    i++;
  }
  return -1;
}

/** Index of `</name` (any case) at or after `from`, or -1. */
function closingTagStart(html: string, name: string, from: number): number {
  const pattern = new RegExp(`</${name}(?=[\\s/>])`, "gi");
  pattern.lastIndex = from;
  return pattern.exec(html)?.index ?? -1;
}

/**
 * Removes the start and end tags of elements nested deeper than `maxDepth` (their text and the tags around them
 * stay), so the parsers never see a deep tree: linkedom and Readability slow down sharply with depth (2000
 * nested divs, 22 KB, took Readability 26 s). One linear pass; an approximation of the HTML tokenizer, which is
 * enough because the worker's time limit still bounds anything it misjudges. Returns `html` itself when nothing
 * is that deep.
 */
export function flattenDeepNesting(html: string, maxDepth: number = MAX_NESTING_DEPTH): string {
  const out: string[] = [];
  let copied = 0;
  const stack: { name: string; kept: boolean }[] = [];
  const openCount = new Map<string, number>();
  let keptDepth = 0;
  const drop = (from: number, to: number) => {
    out.push(html.slice(copied, from));
    copied = to;
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const next = html.charCodeAt(lt + 1);
    if (next === 33 || next === 63) {
      // <!doctype …>, <![CDATA[ … ]]>, <? … >
      const end = html.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    const closing = next === 47;
    TAG_NAME.lastIndex = closing ? lt + 2 : lt + 1;
    const match = TAG_NAME.exec(html);
    if (!match) {
      i = lt + 1;
      continue;
    }
    const name = match[0].toLowerCase();
    const end = tagEnd(html, TAG_NAME.lastIndex);
    if (end < 0) break; // an unterminated tag: the rest is text to the parser

    if (closing) {
      if ((openCount.get(name) ?? 0) > 0) {
        // Close everything up to the matching element, like the parser does for mis-nested tags.
        let entry: { name: string; kept: boolean } | undefined;
        do {
          entry = stack.pop();
          if (!entry) break;
          openCount.set(entry.name, (openCount.get(entry.name) ?? 1) - 1);
          if (entry.kept) keptDepth--;
        } while (entry.name !== name);
        if (entry && !entry.kept) drop(lt, end);
      }
      i = end;
      continue;
    }

    if (RAW_TEXT_ELEMENTS.has(name)) {
      const close = closingTagStart(html, name, end);
      if (close < 0) break;
      i = close + 2 + name.length;
      continue;
    }
    if (name === "plaintext") break;
    const selfClosing = html.charCodeAt(end - 2) === 47;
    if (VOID_ELEMENTS.has(name) || OPTIONAL_END_ELEMENTS.has(name) || selfClosing) {
      i = end;
      continue;
    }
    const kept = keptDepth < maxDepth;
    stack.push({ name, kept });
    openCount.set(name, (openCount.get(name) ?? 0) + 1);
    if (kept) keptDepth++;
    else drop(lt, end);
    i = end;
  }
  if (copied === 0) return html;
  out.push(html.slice(copied));
  return out.join("");
}

/** What the parsers are given: at most `MAX_EXTRACT_HTML_CHARS`, without elements nested too deeply. */
export function boundedHtml(html: string): string {
  return flattenDeepNesting(html.length > MAX_EXTRACT_HTML_CHARS ? html.slice(0, MAX_EXTRACT_HTML_CHARS) : html);
}

// ---------------------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------------------

/** Extracts the readable part of an HTML page as Markdown. Never throws for odd markup. */
export function extractHtml(rawHtml: string, pageUrl: string): ExtractedPage {
  const html = boundedHtml(rawHtml);
  const turndown = createTurndown(pageUrl);
  const { document } = parse(html);
  const docTitle = titleOf(document);

  let article: { title?: string | null; content?: string | null; textContent?: string | null } | null = null;
  try {
    article = new Readability(document as unknown as ReadabilityDocument, { keepClasses: false }).parse();
  } catch {
    article = null;
  }

  let markdown = "";
  if (article?.content && (article.textContent ?? "").trim().length >= MIN_ARTICLE_CHARS) {
    const { document: fragment } = parse(`<!doctype html><html><body>${article.content}</body></html>`);
    if (fragment.body) {
      stripAll(fragment.body, NEVER_CONTENT);
      markdown = turndown.turndown(fragment.body as unknown as TurndownInput);
    }
  }
  if (markdown.trim() === "") {
    const { document: whole } = parse(html);
    const body = whole.body;
    if (body) {
      stripAll(body, [...NEVER_CONTENT, ...BOILERPLATE]);
      markdown = turndown.turndown(body as unknown as TurndownInput);
    }
  }

  const title = (article?.title ?? "").trim() || docTitle;
  return { ...(title ? { title } : {}), markdown: tidy(markdown) };
}

// ---------------------------------------------------------------------------------------------------------
// Worker entry: loaded as an extraction worker (extractor.ts), extract `workerData` and post one reply.
// ---------------------------------------------------------------------------------------------------------

if (parentPort && isExtractJob(workerData)) {
  let reply: ExtractReply;
  try {
    const page = extractHtml(workerData.html, workerData.url);
    reply = { ok: true, markdown: page.markdown, ...(page.title ? { title: page.title } : {}) };
  } catch (error) {
    reply = { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  parentPort.postMessage(reply);
}
