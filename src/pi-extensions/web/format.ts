// What the model reads: budgets from the context window, the search result list, and the frame around one
// page of a fetched document. Every result starts with the untrusted-content header (docs/design/services.md
// 5.5 and 5.10).

import {
  estimateTokens,
  PI_DEFAULT_CONTEXT_WINDOW,
  truncateToTokens,
  webFetchBudgetTokens,
  webSearchBudgetTokens,
} from "@shared/budget";
import {
  formatPageHeader,
  untrustedContentHeader,
  WEB_PROVIDER_NAMES,
  type WebProviderId,
  type WebSearchResultItem,
} from "@shared/web";

export interface ContextUsageLike {
  tokens: number | null;
  contextWindow: number;
}

export interface WebBudgets {
  contextWindow: number;
  usedTokens: number;
  /** Tokens for one `web_fetch` result. */
  fetch: number;
  /** Tokens for one `web_search` result list. */
  search: number;
}

/** Budgets from `ctx.getContextUsage()`, falling back to the model's window, then to Pi's default. */
export function webBudgets(usage: ContextUsageLike | undefined, modelWindow?: number): WebBudgets {
  const window =
    usage && usage.contextWindow > 0
      ? usage.contextWindow
      : modelWindow && modelWindow > 0
        ? modelWindow
        : PI_DEFAULT_CONTEXT_WINDOW;
  const used = usage?.tokens ?? 0;
  return {
    contextWindow: window,
    usedTokens: used,
    fetch: webFetchBudgetTokens(window, used),
    search: webSearchBudgetTokens(window),
  };
}

function clip(text: string, tokens: number): string {
  const cut = truncateToTokens(text, tokens);
  return cut.truncated ? `${cut.head.trimEnd()}…` : text;
}

/** The "host" named in the untrusted header of a search result list, e.g. `Brave search`. */
export function searchSource(provider: WebProviderId): string {
  return `${WEB_PROVIDER_NAMES[provider]} search`;
}

/** Title + URL + snippet blocks, trimmed to fit `budgetTokens` (snippets first, then trailing results). */
export function formatSearchResults(
  provider: WebProviderId,
  query: string,
  results: readonly WebSearchResultItem[],
  budgetTokens: number,
): { text: string; shown: WebSearchResultItem[] } {
  const header = `${untrustedContentHeader(searchSource(provider))}\nResults for "${clip(query, 60)}":`;
  if (results.length === 0) {
    return {
      text: `${untrustedContentHeader(searchSource(provider))}\nNo results for "${clip(query, 60)}".`,
      shown: [],
    };
  }
  const heads = results.map((r, i) => `${i + 1}. ${clip(r.title, 30)}\n${r.url}`);
  const fixed = estimateTokens(header) + heads.reduce((sum, h) => sum + estimateTokens(h) + 2, 0);
  const snippetCap = Math.max(25, Math.floor((budgetTokens - fixed) / results.length) - 1);

  let text = header;
  const shown: WebSearchResultItem[] = [];
  for (const [index, result] of results.entries()) {
    const snippet = result.snippet ? `\n${clip(result.snippet, snippetCap)}` : "";
    const block = `\n\n${heads[index] ?? ""}${snippet}`;
    if (shown.length > 0 && estimateTokens(text + block) > budgetTokens) break;
    text += block;
    shown.push(result);
  }
  return { text, shown };
}

export interface PageFrame {
  /** Host of the final URL, for the untrusted header. */
  host: string;
  page: number;
  pages: number;
  title?: string;
  /** Shown when the request was redirected. */
  redirectedTo?: string;
  /** Shown when `find` chose the page. */
  found?: string;
}

const TITLE_TOKENS = 40;
const URL_TOKENS = 80;

function frameLines(frame: PageFrame): string[] {
  const lines = [untrustedContentHeader(frame.host), formatPageHeader(frame.page, frame.pages)];
  if (frame.found !== undefined) lines.push(`Found "${clip(frame.found, 30)}" on page ${frame.page}.`);
  if (frame.title) lines.push(`Title: ${clip(frame.title, TITLE_TOKENS)}`);
  if (frame.redirectedTo) lines.push(`Redirected to: ${clip(frame.redirectedTo, URL_TOKENS)}`);
  return lines;
}

/**
 * Tokens left for the page body once the frame is paid for. The widest page header and a `find` line are
 * always counted, so the page layout of a document does not depend on the page or on `find`.
 */
export function pageBodyBudget(totalBudget: number, frame: Omit<PageFrame, "page" | "pages" | "found">): number {
  const widest = frameLines({ ...frame, page: 9999, pages: 10_000, found: "x".repeat(120) });
  const overhead = estimateTokens(`${widest.join("\n")}\n\n`) + 2;
  return Math.max(200, Math.floor(totalBudget - overhead));
}

/** The text of one page: untrusted header, page header, optional title / redirect lines, then the body. */
export function formatFetchPage(frame: PageFrame, body: string): string {
  const content = body.trim() === "" ? "(no text content)" : body;
  return `${frameLines(frame).join("\n")}\n\n${content}`;
}

/** Longest redirect target repeated to the model; a longer one is named as too long instead. */
export const MAX_REDIRECT_URL_CHARS = 2048;

/**
 * The result for a redirect to another origin, which `web_fetch` does not follow: the model can fetch the
 * target with a new call, and that call goes through the approval gate.
 */
export function formatCrossOriginRedirect(host: string, target: string): string {
  const where =
    target.length <= MAX_REDIRECT_URL_CHARS
      ? `Redirected to another site: ${target}\nNot followed. To read it, call web_fetch with that URL.`
      : `Redirected to another site with a URL longer than ${MAX_REDIRECT_URL_CHARS} characters. Not followed.`;
  return `${untrustedContentHeader(host)}\n${where}`;
}
