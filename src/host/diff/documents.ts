// The documents behind the native diff editor (scheme `pia-diff`), without VS Code (docs/design/core.md §6.2).
//
// Each opened diff is a pair of virtual files `/<n>/<side>/<file name>`; keeping the file name lets VS Code pick
// the language. A proposal (an edit waiting for approval) has a read-only left side (the file as it is) and an
// editable right side (the proposed content); a finished change has two read-only sides. Nothing here touches the
// real file.
//
// The user's decision in the editor (Accept / Reject) is reported once through the request's `onDecision`, with the
// right side's text when it differs from what the agent proposed (core.md §6.4).

import type { DiffDecision, DiffRequest } from "../ports";

export type DiffSide = "current" | "proposed" | "before" | "after";

export interface DiffFileStat {
  size: number;
  ctime: number;
  mtime: number;
  readonly: boolean;
}

export interface OpenDiff {
  readonly key: string;
  /** URI paths of the two sides. */
  readonly left: string;
  readonly right: string;
  /** The path shown in the tab title (workspace-relative when possible). */
  readonly title: string;
  /** True for a change waiting for approval. */
  readonly proposal: boolean;
  /** Set once the user accepted or rejected the proposal here. */
  decided: boolean;
}

interface Entry extends OpenDiff {
  /** The agent's proposal, to tell whether the user edited it. */
  proposed: string;
  onDecision: ((decision: DiffDecision) => void) | undefined;
  order: number;
}

interface File {
  content: Uint8Array;
  readonly: boolean;
  ctime: number;
  mtime: number;
  key: string;
}

/** Finished-change diffs kept at most; the oldest are dropped first (proposals are never dropped). */
const MAX_DIFFS = 50;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter((part) => part !== "");
  const name = parts[parts.length - 1] ?? "file";
  // Path segments of a URI: keep it a single, harmless segment.
  return name.replace(/[?#%]/g, "_") || "file";
}

export class DiffDocuments {
  private readonly files = new Map<string, File>();
  private readonly diffs = new Map<string, Entry>();
  private counter = 0;
  private readonly listeners = new Set<(paths: string[]) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Paths whose content changed (for the file system provider's change event). */
  onDidChange(listener: (paths: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(paths: string[]): void {
    for (const listener of [...this.listeners]) listener(paths);
  }

  /**
   * Registers a diff, or refreshes the one with the same key (when it is still undecided). Returns the sides to
   * show. A request without a key always gets a new pair.
   */
  open(request: DiffRequest): OpenDiff {
    const key = request.key ?? `diff-${this.counter + 1}`;
    const proposal = request.onDecision !== undefined;
    const existing = this.diffs.get(key);
    if (existing && !existing.decided) {
      this.replace(existing.left, request.before ?? "");
      this.replace(existing.right, request.after);
      existing.proposed = request.after;
      existing.onDecision = request.onDecision;
      return existing;
    }
    if (existing) this.close(key);
    const n = ++this.counter;
    const name = fileNameOf(request.path);
    const sides: [DiffSide, DiffSide] = proposal ? ["current", "proposed"] : ["before", "after"];
    const entry: Entry = {
      key,
      left: `/${n}/${sides[0]}/${name}`,
      right: `/${n}/${sides[1]}/${name}`,
      title: request.title,
      proposal,
      decided: false,
      proposed: request.after,
      onDecision: request.onDecision,
      order: n,
    };
    const time = this.now();
    this.files.set(entry.left, {
      content: encoder.encode(request.before ?? ""),
      readonly: true,
      ctime: time,
      mtime: time,
      key,
    });
    this.files.set(entry.right, {
      content: encoder.encode(request.after),
      readonly: !proposal,
      ctime: time,
      mtime: time,
      key,
    });
    this.diffs.set(key, entry);
    this.evict();
    return entry;
  }

  /**
   * Puts a recomputed proposal into the undecided proposal with the same key, in place (the same sides, so an open
   * editor shows the new content). Undefined when there is no such proposal: nothing is opened.
   */
  refresh(request: DiffRequest): OpenDiff | undefined {
    const existing = request.key === undefined ? undefined : this.diffs.get(request.key);
    if (!existing?.proposal || existing.decided || request.onDecision === undefined) return undefined;
    return this.open(request);
  }

  private replace(path: string, text: string): void {
    const file = this.files.get(path);
    if (!file) return;
    file.content = encoder.encode(text);
    file.mtime = Math.max(this.now(), file.mtime + 1);
    this.changed([path]);
  }

  private evict(): void {
    const finished = [...this.diffs.values()].filter((d) => !d.proposal).sort((a, b) => a.order - b.order);
    while (finished.length > MAX_DIFFS) {
      const oldest = finished.shift();
      if (oldest) this.close(oldest.key);
    }
  }

  get(key: string): OpenDiff | undefined {
    return this.diffs.get(key);
  }

  /** The diff a side belongs to. */
  diffOf(path: string): OpenDiff | undefined {
    const key = this.files.get(path)?.key;
    return key === undefined ? undefined : this.diffs.get(key);
  }

  stat(path: string): DiffFileStat | undefined {
    const file = this.files.get(path);
    if (!file) return undefined;
    return { size: file.content.byteLength, ctime: file.ctime, mtime: file.mtime, readonly: file.readonly };
  }

  read(path: string): Uint8Array | undefined {
    return this.files.get(path)?.content;
  }

  /** Saving the right side of a proposal. The other sides and unknown paths refuse. */
  write(path: string, content: Uint8Array): "ok" | "notFound" | "readonly" {
    const file = this.files.get(path);
    if (!file) return "notFound";
    if (file.readonly) return "readonly";
    file.content = new Uint8Array(content);
    file.mtime = Math.max(this.now(), file.mtime + 1);
    this.changed([path]);
    return "ok";
  }

  /** The text of the right side as stored (without unsaved changes in an open editor). */
  storedRightText(key: string): string | undefined {
    const diff = this.diffs.get(key);
    const content = diff ? this.files.get(diff.right)?.content : undefined;
    return content === undefined ? undefined : decoder.decode(content);
  }

  /**
   * The user accepted (with the right side's current text) or rejected the proposal in the editor. Reports the
   * decision once; false when there is nothing to decide.
   */
  decide(key: string, accept: boolean, rightText?: string): boolean {
    const diff = this.diffs.get(key);
    if (!diff?.proposal || diff.decided) return false;
    diff.decided = true;
    const text = rightText ?? this.storedRightText(key);
    let decision: DiffDecision;
    if (!accept) decision = { accept: false };
    else if (text !== undefined && text !== diff.proposed) decision = { accept: true, content: text };
    else decision = { accept: true };
    diff.onDecision?.(decision);
    return true;
  }

  /** Forgets a diff and its documents. Returns the paths that were removed. */
  close(key: string): string[] {
    const diff = this.diffs.get(key);
    if (!diff) return [];
    this.diffs.delete(key);
    this.files.delete(diff.left);
    this.files.delete(diff.right);
    return [diff.left, diff.right];
  }

  get size(): number {
    return this.diffs.size;
  }
}
