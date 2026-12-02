// HTML → Markdown extraction for `web_fetch`. Built as the lazily loaded `web-extract.mjs`, so chat startup
// does not pay for linkedom, Readability and Turndown: the main bundle imports it on the first HTML fetch.
//
// Pipeline: linkedom parses the page → Readability keeps the main content (falls back to the body without
// navigation, header, footer and asides) → Turndown writes Markdown. Images are dropped (they cost tokens and
// a text model cannot see them); relative links are made absolute against the page URL.

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type TurndownService from "turndown";
// The browser build has no bundled DOM parser; we pass linkedom nodes, never strings (see turndown-browser.d.ts).
import Turndown from "turndown/lib/turndown.browser.es.js";

export interface ExtractedPage {
  title?: string;
  markdown: string;
}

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

/** Extracts the readable part of an HTML page as Markdown. Never throws for odd markup. */
export function extractHtml(html: string, pageUrl: string): ExtractedPage {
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
