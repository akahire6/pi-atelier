// `@` mention search: the special items (selection, problems, terminal), workspace files and folders ranked by a
// fuzzy match with open and recently used files first, and workspace symbols. Bounded by a result limit and a
// time budget. Pure ranking plus a small orchestration over the IdeContext port.

import type { MentionItemVM } from "@shared/protocol/viewmodel";
import { problemSummary } from "./chips";
import { baseName, displayPath, rangeLabel, rangeSuffix } from "./paths";
import type { IdeContext, IdeFileEntry, IdeSymbol } from "./types";

export const MENTION_DEFAULT_LIMIT = 30;
/** Total time `searchMentions` may take. The file walk continues in the background after it. */
export const MENTION_BUDGET_MS = 250;
/** Shortest query that asks the symbol provider. */
const SYMBOL_MIN_QUERY = 2;
const SYMBOL_MAX = 10;

// ---------------------------------------------------------------------------------------------
// Fuzzy scoring
// ---------------------------------------------------------------------------------------------

/** Lower-cases, uses `/`, and drops a leading `@`, `./` and quotes. */
export function normalizeQuery(query: string): string {
  return query.trim().replace(/^@/, "").replace(/^"|"$/g, "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function isBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const before = text[index - 1] ?? "";
  if ("/\\_-. ".includes(before)) return true;
  const ch = text[index] ?? "";
  // camelCase hump: a capital after a lower-case letter.
  return /[a-z0-9]/.test(before) && /[A-Z]/.test(ch);
}

/**
 * Scores `target` against a normalized query: undefined when the query is not a subsequence. Higher is better.
 * Rewards a match at the start, at word boundaries and in runs; penalizes gaps and long targets.
 */
export function fuzzyScore(query: string, target: string): number | undefined {
  if (query === "") return 0;
  const lower = target.toLowerCase();
  const substring = lower.indexOf(query);
  let score = 0;
  if (substring !== -1) {
    score += 60 + query.length * 4;
    if (substring === 0) score += 40;
    else if (isBoundary(target, substring)) score += 25;
  }
  let qi = 0;
  let last = -2;
  let firstMatch = -1;
  for (let ti = 0; ti < lower.length && qi < query.length; ti++) {
    if (lower[ti] !== query[qi]) continue;
    if (firstMatch === -1) firstMatch = ti;
    if (ti === last + 1) score += 6;
    else if (last >= 0) score -= Math.min(6, ti - last - 1);
    if (isBoundary(target, ti)) score += 8;
    last = ti;
    qi++;
  }
  if (qi < query.length) return undefined;
  if (firstMatch === 0) score += 10;
  return score - target.length * 0.05;
}

/** Score of a path: a match within the last segment counts far more than one spread over the folders. */
export function pathScore(query: string, display: string): number | undefined {
  const terms = query.split(/\s+/).filter((t) => t !== "");
  if (terms.length === 0) return 0;
  const base = baseName(display);
  let total = 0;
  for (const term of terms) {
    let best: number | undefined;
    if (!term.includes("/")) {
      const onBase = fuzzyScore(term, base);
      if (onBase !== undefined) {
        best = onBase + 100;
        const lower = base.toLowerCase();
        if (lower === term) best += 200;
        else if (lower.replace(/\.[^.]*$/, "") === term) best += 150;
      }
    }
    const onPath = fuzzyScore(term, display);
    if (onPath !== undefined && (best === undefined || onPath > best)) best = onPath;
    if (best === undefined) return undefined;
    total += best;
  }
  return total;
}

// ---------------------------------------------------------------------------------------------
// Ranking files and folders
// ---------------------------------------------------------------------------------------------

export interface RankInput {
  /** Normalized query (see `normalizeQuery`). */
  query: string;
  entries: readonly IdeFileEntry[];
  /** Absolute paths, most recently used first. */
  open: readonly string[];
  recent: readonly string[];
  cwd: string;
  limit: number;
}

interface Ranked {
  item: MentionItemVM;
  score: number;
  display: string;
}

function entryItem(entry: IdeFileEntry, cwd: string): MentionItemVM {
  const display = displayPath(entry.abs, cwd);
  if (entry.kind === "folder") {
    const folder = display.endsWith("/") ? display : `${display}/`;
    return { kind: "folder", label: `${baseName(display)}/`, detail: folder, path: folder };
  }
  return { kind: "file", label: baseName(display), detail: display, path: display };
}

/**
 * Files and folders for a query. Open files rank first, then recently used ones, then the rest by score.
 * With an empty query: open files, recent files, then the shallowest entries.
 */
export function rankEntries(input: RankInput): MentionItemVM[] {
  const { query, cwd, limit } = input;
  if (limit <= 0) return [];
  const openRank = new Map<string, number>();
  input.open.forEach((abs, i) => {
    if (!openRank.has(abs)) openRank.set(abs, i);
  });
  const recentRank = new Map<string, number>();
  input.recent.forEach((abs, i) => {
    if (!recentRank.has(abs)) recentRank.set(abs, i);
  });
  const boost = (abs: string): number => {
    const open = openRank.get(abs);
    if (open !== undefined) return 400 - Math.min(open, 100);
    const recent = recentRank.get(abs);
    if (recent !== undefined) return 200 - Math.min(recent, 100);
    return 0;
  };

  // Open and recent files that the walk did not list (outside the workspace, or not reached yet) still count.
  const known = new Map<string, IdeFileEntry>();
  for (const entry of input.entries) known.set(entry.abs, entry);
  for (const abs of [...input.open, ...input.recent]) if (!known.has(abs)) known.set(abs, { abs, kind: "file" });

  const ranked: Ranked[] = [];
  for (const entry of known.values()) {
    const item = entryItem(entry, cwd);
    const display = item.detail ?? item.label;
    if (query === "") {
      const extra = boost(entry.abs);
      const depth = display.split("/").filter((s) => s !== "").length;
      ranked.push({ item, display, score: extra > 0 ? 1000 + extra : -depth * 10 - (entry.kind === "folder" ? 0 : 1) });
      continue;
    }
    const score = pathScore(query, display);
    if (score === undefined) continue;
    // A folder yields to a file of the same name, unless the query is a path (`src/pay` → `src/payment/`).
    const folderPenalty = entry.kind === "folder" && !query.includes("/") ? 5 : 0;
    ranked.push({ item, display, score: score + boost(entry.abs) - folderPenalty });
  }
  const alphabetical = (a: Ranked, b: Ranked) => {
    const x = a.display.toLowerCase();
    const y = b.display.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  };
  ranked.sort((a, b) =>
    query === ""
      ? b.score - a.score || alphabetical(a, b)
      : b.score - a.score || a.display.length - b.display.length || alphabetical(a, b),
  );
  return ranked.slice(0, limit).map((r) => r.item);
}

// ---------------------------------------------------------------------------------------------
// Special items and symbols
// ---------------------------------------------------------------------------------------------

/** Words that bring up a special item (English and Japanese). */
const SPECIAL_KEYWORDS: Record<"selection" | "diagnostics" | "terminal", string[]> = {
  selection: ["selection", "選択"],
  diagnostics: ["problems", "diagnostics", "errors", "warnings", "問題", "エラー"],
  terminal: ["terminal", "ターミナル"],
};

function matchesKeyword(kind: keyof typeof SPECIAL_KEYWORDS, query: string): boolean {
  if (query === "") return true;
  return SPECIAL_KEYWORDS[kind].some((word) => word.startsWith(query));
}

/**
 * Selection, problems and terminal entries that apply right now and match the query. Their `label` is empty: the
 * webview names them by `kind` in the user's language ("Selection", "問題" …); `detail` is raw data.
 */
export function specialItems(ide: IdeContext, cwd: string, query: string): MentionItemVM[] {
  const out: MentionItemVM[] = [];
  if (matchesKeyword("selection", query)) {
    const selection = ide.selection();
    if (selection) {
      const display = displayPath(selection.abs, cwd);
      out.push({ kind: "selection", label: "", detail: `${display}:${rangeLabel(selection)}` });
    }
  }
  if (matchesKeyword("diagnostics", query)) {
    const summary = problemSummary(ide, cwd);
    if (summary) out.push({ kind: "diagnostics", label: "", detail: summary.detail });
  }
  if (matchesKeyword("terminal", query)) {
    const name = ide.activeTerminalName();
    if (name !== undefined) out.push({ kind: "terminal", label: "", detail: name });
  }
  return out;
}

/**
 * A symbol, offered as a file reference with its line range (`@src/auth.ts#L10-L24`): the composer inserts the
 * path and the model reads those lines itself.
 */
export function symbolItem(symbol: IdeSymbol, cwd: string): MentionItemVM {
  const display = displayPath(symbol.abs, cwd);
  const range = { start: symbol.start, end: Math.max(symbol.start, symbol.end) };
  const label = symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name;
  return { kind: "symbol", label, detail: `${display}${rangeSuffix(range)}`, path: `${display}${rangeSuffix(range)}` };
}

export interface SearchOptions {
  cwd: string;
  query: string;
  limit?: number;
  budgetMs?: number;
  now?(): number;
}

/** The `mention.search` reply: special items, then files and folders, then symbols. */
export async function searchMentions(ide: IdeContext, options: SearchOptions): Promise<MentionItemVM[]> {
  const now = options.now ?? Date.now;
  const limit = Math.max(1, options.limit ?? MENTION_DEFAULT_LIMIT);
  const budget = options.budgetMs ?? MENTION_BUDGET_MS;
  const started = now();
  const query = normalizeQuery(options.query);
  const special = specialItems(ide, options.cwd, query);

  const wantSymbols = query.length >= SYMBOL_MIN_QUERY && !query.includes("/");
  const [walk, symbols] = await Promise.all([
    ide.workspaceEntries({ deadline: started + budget }).catch(() => ({ entries: [], complete: false })),
    wantSymbols ? ide.symbols(options.query.trim(), budget).catch(() => [] as IdeSymbol[]) : Promise.resolve([]),
  ]);

  const symbolItems: MentionItemVM[] = [];
  const seen = new Set<string>();
  for (const symbol of symbols) {
    if (symbolItems.length >= SYMBOL_MAX) break;
    const item = symbolItem(symbol, options.cwd);
    if (item.path === undefined || seen.has(item.path)) continue;
    if (fuzzyScore(query, item.label) === undefined) continue;
    seen.add(item.path);
    symbolItems.push(item);
  }

  // Symbols keep a few places at the end of the list; files take whatever they leave.
  const room = Math.max(0, limit - special.length);
  const files = rankEntries({
    query,
    entries: walk.entries,
    open: ide.openFiles(),
    recent: ide.recentFiles(),
    cwd: options.cwd,
    limit: room,
  });
  const symbolSlots = Math.min(symbolItems.length, Math.max(3, Math.floor(limit / 4)));
  const fileCount = Math.min(files.length, room - symbolSlots);
  return [...special, ...files.slice(0, fileCount), ...symbolItems.slice(0, room - fileCount)].slice(0, limit);
}
