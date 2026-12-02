// The session tree of one session file, shaped for a native TreeView (webview.md §6.2), following Pi's `/tree`
// (dist/modes/interactive/components/tree-selector.js):
//
// - Entries are kept small (`TreeEntry`): a text preview, tool call summaries, labels, summaries. No base64.
// - Labels come from `label` entries (the latest one per target wins; an empty one clears it).
// - Children are ordered by time, with the branch that holds the current leaf first.
// - Filters are Pi's: default (no settings / bookkeeping entries), no-tools (also no tool results), user-only,
//   labeled-only, all. Usage entries are never shown; an assistant message with only tool calls is hidden unless
//   it is the current leaf or ended with an error. Hidden entries hand their children to the nearest visible
//   ancestor.
// - Shape: a straight run of entries is a list of siblings; only a branch point nests. After a branch point
//   comes a "branch" node whose children are the alternatives; each alternative holds the rest of its run.
//
// The model can be filled incrementally (`SessionTreeFile` reads only appended lines). No `vscode` import.

import type { EntryId } from "@shared/protocol/common";
import { isSessionEntryLike, isSessionHeader, type SessionHeader } from "@shared/protocol/pi-rpc";
import { type FileCursor, readAppended } from "./jsonlTail";

export const TREE_FILTERS = ["default", "no-tools", "user-only", "labeled-only", "all"] as const;
export type TreeFilter = (typeof TREE_FILTERS)[number];

export function isTreeFilter(value: unknown): value is TreeFilter {
  return typeof value === "string" && (TREE_FILTERS as readonly string[]).includes(value);
}

/** Longest text kept per entry (the label shows 200 characters, the tooltip the rest). */
const TEXT_CHARS = 1000;
/** Longest summary kept (compaction and branch summaries are shown in tooltips). */
const SUMMARY_CHARS = 4000;
/** Characters of a label line. */
const PREVIEW_CHARS = 200;

/** What the tree keeps of one session entry. */
export interface TreeEntry {
  id: EntryId;
  parentId: EntryId | null;
  type: string;
  timestamp: string;
  /** Position in the file. */
  seq: number;
  /** Message role (`message` entries). */
  role?: string;
  /** Text of a message (text blocks only), a custom message, or an error. Raw, truncated. */
  text?: string;
  /** An assistant message with non-blank text. */
  hasText?: boolean;
  stopReason?: string;
  errorMessage?: string;
  /** Tool calls of an assistant message. */
  toolCalls?: { id: string; display: string }[];
  /** Tool result: the call it answers, and the tool's name. */
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** `bashExecution` command. */
  command?: string;
  customType?: string;
  /** Compaction. */
  tokensBefore?: number;
  /** Compaction or branch summary (raw Markdown, truncated). */
  summary?: string;
  /** Label entry: its target and value (absent clears). */
  targetId?: string;
  label?: string;
  /** Session info: the name it sets (absent or empty clears it). */
  name?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  /** Context edit. */
  replacement?: "omit" | "replace";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content)
    if (isObject(block) && block.type === "text" && typeof block.text === "string") out += block.text;
  return out;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** Pi's `formatToolCall`: `[read: ~/src/a.ts:10-20]`, `[bash: npm test]`, `[name: {"a":1}...]`. */
export function formatToolCall(name: string, args: unknown, homeDir: string): string {
  const a = isObject(args) ? args : {};
  const shorten = (p: string) => (homeDir && p.startsWith(homeDir) ? `~${p.slice(homeDir.length)}` : p);
  const pathArg = () => shorten(String(a.path || a.file_path || ""));
  switch (name) {
    case "read": {
      let display = pathArg();
      const offset = typeof a.offset === "number" ? a.offset : undefined;
      const limit = typeof a.limit === "number" ? a.limit : undefined;
      if (offset !== undefined || limit !== undefined) {
        const start = offset ?? 1;
        const end = limit !== undefined ? start + limit - 1 : "";
        display += `:${start}${end !== "" ? `-${end}` : ""}`;
      }
      return `[read: ${display}]`;
    }
    case "write":
      return `[write: ${pathArg()}]`;
    case "edit":
      return `[edit: ${pathArg()}]`;
    case "bash": {
      const raw = String(a.command || "");
      const cmd = raw
        .replace(/[\n\t]/g, " ")
        .trim()
        .slice(0, 50);
      return `[bash: ${cmd}${raw.length > 50 ? "..." : ""}]`;
    }
    case "grep":
      return `[grep: /${String(a.pattern || "")}/ in ${shorten(String(a.path || "."))}]`;
    case "find":
      return `[find: ${String(a.pattern || "")} in ${shorten(String(a.path || "."))}]`;
    case "ls":
      return `[ls: ${shorten(String(a.path || "."))}]`;
    default: {
      const json = JSON.stringify(a) ?? "{}";
      return `[${name}: ${json.slice(0, 40)}${json.length > 40 ? "..." : ""}]`;
    }
  }
}

/** Keeps what the tree needs of one parsed entry line. Undefined for anything that is not an entry. */
export function toTreeEntry(record: unknown, seq: number, homeDir: string): TreeEntry | undefined {
  if (!isSessionEntryLike(record)) return undefined;
  const r = record as unknown as Record<string, unknown>;
  const entry: TreeEntry = {
    id: record.id,
    parentId: record.parentId,
    type: record.type,
    timestamp: typeof record.timestamp === "string" ? record.timestamp : "",
    seq,
  };
  switch (record.type) {
    case "message": {
      const message = isObject(r.message) ? r.message : {};
      const role = str(message.role) ?? "unknown";
      entry.role = role;
      if (role === "user" || role === "assistant" || role === "custom") {
        const text = textOf(message.content);
        if (text) entry.text = clip(text, TEXT_CHARS);
      }
      if (role === "assistant") {
        entry.hasText = textOf(message.content).trim().length > 0;
        const stopReason = str(message.stopReason);
        if (stopReason) entry.stopReason = stopReason;
        const errorMessage = str(message.errorMessage);
        if (errorMessage) entry.errorMessage = clip(errorMessage, TEXT_CHARS);
        const calls: { id: string; display: string }[] = [];
        if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (isObject(block) && block.type === "toolCall" && typeof block.id === "string") {
              calls.push({
                id: block.id,
                display: formatToolCall(String(block.name ?? "tool"), block.arguments, homeDir),
              });
            }
          }
        }
        if (calls.length > 0) entry.toolCalls = calls;
      } else if (role === "toolResult") {
        const toolCallId = str(message.toolCallId);
        if (toolCallId) entry.toolCallId = toolCallId;
        const toolName = str(message.toolName);
        if (toolName) entry.toolName = toolName;
        if (message.isError === true) entry.isError = true;
      } else if (role === "bashExecution") {
        entry.command = clip(str(message.command) ?? "", TEXT_CHARS);
      } else if (role === "branchSummary" || role === "compactionSummary") {
        const summary = str(message.summary);
        if (summary) entry.summary = clip(summary, SUMMARY_CHARS);
      }
      break;
    }
    case "custom_message": {
      entry.customType = str(r.customType) ?? "";
      const text = textOf(r.content);
      if (text) entry.text = clip(text, TEXT_CHARS);
      break;
    }
    case "compaction":
      entry.tokensBefore = typeof r.tokensBefore === "number" ? r.tokensBefore : 0;
      entry.summary = clip(str(r.summary) ?? "", SUMMARY_CHARS);
      break;
    case "branch_summary": {
      entry.summary = clip(str(r.summary) ?? "", SUMMARY_CHARS);
      break;
    }
    case "label": {
      const targetId = str(r.targetId);
      if (targetId) entry.targetId = targetId;
      const label = str(r.label);
      if (label) entry.label = label;
      break;
    }
    case "session_info": {
      const name = str(r.name);
      if (name) entry.name = name;
      break;
    }
    case "model_change":
      entry.provider = str(r.provider) ?? "";
      entry.modelId = str(r.modelId) ?? "";
      break;
    case "thinking_level_change":
      entry.thinkingLevel = str(r.thinkingLevel) ?? "";
      break;
    case "custom":
      entry.customType = str(r.customType) ?? "";
      break;
    case "context_edit":
      entry.targetId = str(r.targetId) ?? "";
      entry.replacement = r.replacement === null ? "omit" : "replace";
      break;
  }
  return entry;
}

// ---------------------------------------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------------------------------------

export interface LabelInfo {
  label: string;
  /** ISO time of the label entry. */
  timestamp: string;
}

/** Every entry of one session file, in file order, with labels resolved. */
export class TreeModel {
  header: SessionHeader | undefined;
  readonly entries: TreeEntry[] = [];
  readonly byId = new Map<EntryId, TreeEntry>();
  readonly labels = new Map<EntryId, LabelInfo>();
  /** Tool call id → Pi-style call summary, from assistant messages. */
  readonly toolCalls = new Map<string, string>();
  /** The first line was not a session header. */
  notSession = false;
  private readonly homeDir: string;
  private seq = 0;

  constructor(homeDir = "") {
    this.homeDir = homeDir;
  }

  /** Id of the last entry in the file: Pi's leaf after it loads the file. */
  get lastEntryId(): EntryId | null {
    return this.entries[this.entries.length - 1]?.id ?? null;
  }

  reset(): void {
    this.header = undefined;
    this.entries.length = 0;
    this.byId.clear();
    this.labels.clear();
    this.toolCalls.clear();
    this.notSession = false;
    this.seq = 0;
  }

  /** Adds one parsed line. */
  add(record: unknown): void {
    if (this.notSession) return;
    if (!this.header && this.seq === 0 && this.entries.length === 0) {
      if (isSessionHeader(record)) {
        this.header = record;
        return;
      }
      this.notSession = true;
      return;
    }
    const entry = toTreeEntry(record, this.seq++, this.homeDir);
    if (!entry) return;
    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    if (entry.type === "label" && entry.targetId) {
      if (entry.label) this.labels.set(entry.targetId, { label: entry.label, timestamp: entry.timestamp });
      else this.labels.delete(entry.targetId);
    }
    for (const call of entry.toolCalls ?? []) this.toolCalls.set(call.id, call.display);
  }
}

/** Reads a session file into a TreeModel, incrementally. */
export class SessionTreeFile {
  readonly model: TreeModel;
  private cursor: FileCursor | undefined;

  constructor(
    readonly file: string,
    homeDir = "",
  ) {
    this.model = new TreeModel(homeDir);
  }

  /** Reads what changed. Resolves false when nothing changed, and undefined when the file is gone. */
  async update(): Promise<boolean | undefined> {
    const outcome = await readAppended(this.file, this.cursor, {
      onReset: () => this.model.reset(),
      onRecord: (record) => this.model.add(record),
    });
    if (!outcome) {
      this.cursor = undefined;
      this.model.reset();
      return undefined;
    }
    this.cursor = outcome.cursor;
    return !outcome.unchanged;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------------------------------------

/** What an entry shows, before the view adds localized words. Text is raw data. */
export type EntryDisplay =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "assistantAborted" }
  | { kind: "assistantError"; text: string }
  | { kind: "assistantEmpty" }
  | { kind: "tool"; text: string; isError: boolean }
  | { kind: "bash"; text: string }
  | { kind: "message"; role: string }
  | { kind: "customMessage"; customType: string; text: string }
  | { kind: "compaction"; tokensBefore: number }
  | { kind: "branchSummary"; text: string }
  | { kind: "model"; modelId: string }
  | { kind: "thinking"; level: string }
  | { kind: "custom"; customType: string }
  | { kind: "contextEdit"; omit: boolean; targetId: string }
  | { kind: "label"; label: string | undefined }
  | { kind: "title"; name: string | undefined }
  | { kind: "unknown"; type: string };

/** One line: newlines and tabs become spaces, at most 200 characters. */
export function previewLine(text: string): string {
  return text
    .slice(0, PREVIEW_CHARS)
    .replace(/[\n\t\r]/g, " ")
    .trim();
}

export function entryDisplay(entry: TreeEntry, toolCalls: ReadonlyMap<string, string>): EntryDisplay {
  switch (entry.type) {
    case "message":
      switch (entry.role) {
        case "user":
          return { kind: "user", text: previewLine(entry.text ?? "") };
        case "assistant": {
          const text = previewLine(entry.text ?? "");
          if (text) return { kind: "assistant", text };
          if (entry.stopReason === "aborted") return { kind: "assistantAborted" };
          if (entry.errorMessage) return { kind: "assistantError", text: previewLine(entry.errorMessage).slice(0, 80) };
          return { kind: "assistantEmpty" };
        }
        case "toolResult": {
          const call = entry.toolCallId ? toolCalls.get(entry.toolCallId) : undefined;
          return { kind: "tool", text: call ?? `[${entry.toolName ?? "tool"}]`, isError: entry.isError === true };
        }
        case "bashExecution":
          return { kind: "bash", text: previewLine(entry.command ?? "") };
        case "custom":
          return { kind: "customMessage", customType: "custom", text: previewLine(entry.text ?? "") };
        default:
          return { kind: "message", role: entry.role ?? "unknown" };
      }
    case "custom_message":
      return { kind: "customMessage", customType: entry.customType ?? "", text: previewLine(entry.text ?? "") };
    case "compaction":
      return { kind: "compaction", tokensBefore: entry.tokensBefore ?? 0 };
    case "branch_summary":
      return { kind: "branchSummary", text: previewLine(entry.summary ?? "") };
    case "model_change":
      return { kind: "model", modelId: entry.modelId ?? "" };
    case "thinking_level_change":
      return { kind: "thinking", level: entry.thinkingLevel ?? "" };
    case "custom":
      return { kind: "custom", customType: entry.customType ?? "" };
    case "context_edit":
      return { kind: "contextEdit", omit: entry.replacement === "omit", targetId: entry.targetId ?? "" };
    case "label":
      return { kind: "label", label: entry.label };
    case "session_info":
      return { kind: "title", name: entry.name };
    default:
      return { kind: "unknown", type: entry.type };
  }
}

// ---------------------------------------------------------------------------------------------------------
// Filter and shape
// ---------------------------------------------------------------------------------------------------------

const SETTINGS_TYPES: ReadonlySet<string> = new Set([
  "label",
  "context_edit",
  "custom",
  "model_change",
  "thinking_level_change",
  "session_info",
]);

/** Pi's `/tree` visibility rule for one entry. */
export function isVisible(entry: TreeEntry, filter: TreeFilter, isCurrentLeaf: boolean, labeled: boolean): boolean {
  if (entry.type === "usage") return false;
  if (entry.type === "message" && entry.role === "assistant" && !isCurrentLeaf) {
    const errorOrAborted =
      entry.stopReason !== undefined && entry.stopReason !== "stop" && entry.stopReason !== "toolUse";
    if (!entry.hasText && !errorOrAborted) return false;
  }
  const settings = SETTINGS_TYPES.has(entry.type);
  switch (filter) {
    case "user-only":
      return entry.type === "message" && entry.role === "user";
    case "no-tools":
      return !settings && !(entry.type === "message" && entry.role === "toolResult");
    case "labeled-only":
      return labeled;
    case "all":
      return true;
    default:
      return !settings;
  }
}

export interface EntryNode {
  kind: "entry";
  /** The entry id (unique within the tree). */
  id: EntryId;
  entry: TreeEntry;
  display: EntryDisplay;
  label?: LabelInfo;
  /** The current leaf, or its nearest visible ancestor when the leaf itself is hidden. */
  current: boolean;
  /** On the path from the root to the current leaf. */
  onActivePath: boolean;
  /** Only for an alternative after a branch point: the rest of its run. */
  children: TreeNode[];
}

export interface BranchNode {
  kind: "branch";
  /** `branch:<entry id of the branch point>`. */
  id: string;
  /** The entry after which the branches start. */
  parentEntryId: EntryId;
  /** One alternative per child: each holds the rest of its run. */
  children: EntryNode[];
  onActivePath: boolean;
}

export type TreeNode = EntryNode | BranchNode;

export interface ShapedTree {
  roots: TreeNode[];
  /** Every node by id. */
  nodes: Map<string, TreeNode>;
  /** Parent of every node (undefined for a top-level node). */
  parents: Map<string, TreeNode | undefined>;
  /** The node marked current, if any entry is visible. */
  currentId: string | undefined;
  /** The leaf the shape was computed for. */
  leafId: EntryId | null;
  /** Number of visible entries. */
  visibleCount: number;
}

export interface ShapeOptions {
  filter: TreeFilter;
  /** The chat's current leaf. Default (or unknown id): the last entry in the file, as Pi does after a load. */
  leafId?: EntryId | null;
}

export function shapeTree(model: TreeModel, options: ShapeOptions): ShapedTree {
  const { byId } = model;
  const requested = options.leafId;
  const leafId = requested && byId.has(requested) ? requested : model.lastEntryId;

  // Full tree: orphans and self-parented entries become roots (Pi's getTree).
  const kids = new Map<EntryId | null, TreeEntry[]>();
  for (const entry of model.entries) {
    const parent =
      entry.parentId !== null && entry.parentId !== entry.id && byId.has(entry.parentId) ? entry.parentId : null;
    const list = kids.get(parent);
    if (list) list.push(entry);
    else kids.set(parent, [entry]);
  }
  const time = (e: TreeEntry) => {
    const t = Date.parse(e.timestamp);
    return Number.isNaN(t) ? 0 : t;
  };
  for (const list of kids.values()) list.sort((a, b) => time(a) - time(b) || a.seq - b.seq);

  // The active path, leaf to root (guarding against cycles in a damaged file).
  const active = new Set<EntryId>();
  for (let id: EntryId | null = leafId; id !== null && !active.has(id); ) {
    active.add(id);
    const entry = byId.get(id);
    id = entry && entry.parentId !== entry.id ? entry.parentId : null;
  }
  const ordered = (parent: EntryId | null): TreeEntry[] => {
    const list = kids.get(parent) ?? [];
    return [...list.filter((e) => active.has(e.id)), ...list.filter((e) => !active.has(e.id))];
  };

  // Visible entries and their nearest visible ancestor, in display (pre-)order.
  const visibleKids = new Map<EntryId | null, EntryId[]>();
  let visibleCount = 0;
  const stack: { entry: TreeEntry; anchor: EntryId | null }[] = ordered(null)
    .reverse()
    .map((entry) => ({ entry, anchor: null }));
  const seen = new Set<EntryId>();
  while (stack.length > 0) {
    const { entry, anchor } = stack.pop() as { entry: TreeEntry; anchor: EntryId | null };
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    let next = anchor;
    if (isVisible(entry, options.filter, entry.id === leafId, model.labels.has(entry.id))) {
      visibleCount++;
      const list = visibleKids.get(anchor);
      if (list) list.push(entry.id);
      else visibleKids.set(anchor, [entry.id]);
      next = entry.id;
    }
    const children = ordered(entry.id);
    for (let i = children.length - 1; i >= 0; i--) stack.push({ entry: children[i] as TreeEntry, anchor: next });
  }

  // Current: the leaf, else its nearest visible ancestor.
  let currentId: EntryId | undefined;
  const visibleIds = new Set<EntryId>();
  for (const list of visibleKids.values()) for (const id of list) visibleIds.add(id);
  for (let id: EntryId | null = leafId, guard = 0; id !== null && guard <= byId.size; guard++) {
    if (visibleIds.has(id)) {
      currentId = id;
      break;
    }
    const entry = byId.get(id);
    id = entry && entry.parentId !== entry.id ? entry.parentId : null;
  }

  const nodes = new Map<string, TreeNode>();
  const parents = new Map<string, TreeNode | undefined>();
  const entryNode = (id: EntryId, parent: TreeNode | undefined): EntryNode => {
    const entry = byId.get(id) as TreeEntry;
    const label = model.labels.get(id);
    const node: EntryNode = {
      kind: "entry",
      id,
      entry,
      display: entryDisplay(entry, model.toolCalls),
      ...(label ? { label } : {}),
      current: id === currentId,
      onActivePath: active.has(id),
      children: [],
    };
    nodes.set(id, node);
    parents.set(id, parent);
    return node;
  };

  // Each job fills `into` (owned by `owner`) with what follows entry `after`.
  type Job = { after: EntryId; into: TreeNode[]; owner: TreeNode | undefined };
  const roots: TreeNode[] = [];
  const jobs: Job[] = [];
  const top = visibleKids.get(null) ?? [];
  if (top.length === 1) {
    const id = top[0] as EntryId;
    roots.push(entryNode(id, undefined));
    jobs.push({ after: id, into: roots, owner: undefined });
  } else {
    for (const id of top) {
      const head = entryNode(id, undefined);
      roots.push(head);
      jobs.push({ after: id, into: head.children, owner: head });
    }
  }
  while (jobs.length > 0) {
    const { after, into, owner } = jobs.pop() as Job;
    let cursor = after;
    for (;;) {
      const next = visibleKids.get(cursor) ?? [];
      if (next.length === 0) break;
      if (next.length === 1) {
        const id = next[0] as EntryId;
        into.push(entryNode(id, owner));
        cursor = id;
        continue;
      }
      const branch: BranchNode = {
        kind: "branch",
        id: `branch:${cursor}`,
        parentEntryId: cursor,
        children: [],
        onActivePath: next.some((id) => active.has(id)),
      };
      nodes.set(branch.id, branch);
      parents.set(branch.id, owner);
      into.push(branch);
      for (const id of next) {
        const head = entryNode(id, branch);
        branch.children.push(head);
        jobs.push({ after: id, into: head.children, owner: head });
      }
      break;
    }
  }

  return { roots, nodes, parents, currentId, leafId, visibleCount };
}

/** Nodes from the top down to `id` (for revealing it). */
export function pathTo(tree: ShapedTree, id: string): TreeNode[] {
  const out: TreeNode[] = [];
  for (let node = tree.nodes.get(id); node; node = tree.parents.get(node.id)) out.unshift(node);
  return out;
}
