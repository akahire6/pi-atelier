// The attachment tray of one chat (`ChatSnapshot.tray`): chips the user added, plus "live" chips that follow the
// editor (the selection and the active file, per `piAtelier.context.attachSelection` / `attachActiveFile`).
//
// Rules (chip states and thresholds are in src/host/ide/chips.ts):
//   - A live chip follows the editor: it is replaced when the selection or the active file changes and removed when
//     there is none. Changing its state (`attach.set`) or adding the same thing explicitly pins it: it stops
//     following and stays until it is sent or removed.
//   - Same attachment twice (same key: path + range, same text, same image) → one chip, turned `on`.
//   - The active file is not offered while another chip already refers to that file.
//   - Sending removes every `on` chip. A sent or dismissed (×) editor fact is not offered again until the editor
//     state changes (another selection, another file). Suggestions stay.
// Order: `on` chips first, then suggestions, each in the order they appeared. That is also the expansion order.

import { PI_DEFAULT_CONTEXT_WINDOW } from "@shared/budget";
import type { RowPatch, UiDelta } from "@shared/protocol/delta";
import type { SendDelivery } from "@shared/protocol/intents";
import type { ImageContent } from "@shared/protocol/pi-rpc";
import type { AttachmentId, AttachmentVM, ChatSnapshot, UserRowVM } from "@shared/protocol/viewmodel";
import {
  activeFileChipState,
  attachmentVM,
  pasteBudgetTokens,
  payloadKey,
  payloadPath,
  selectionChipState,
  type TrayPayload,
} from "../ide/chips";
import { expandPrompt } from "../ide/prompt";
import type { IdeChange, IdeContext, IdeSelection } from "../ide/types";
import type { IntentResult, Logger, Unsubscribe } from "../ports";

type Live = "selection" | "activeFile";

interface Item {
  readonly id: AttachmentId;
  readonly payload: TrayPayload;
  readonly key: string;
  readonly state: "on" | "suggested";
  readonly origin: "auto" | "user";
  /** Set while the chip follows the editor. */
  readonly live?: Live;
  readonly vm: AttachmentVM;
}

/** What `send` passes to Pi when attachments are expanded. */
export interface OutgoingPrompt {
  /** What the user typed (the user row's `text`). */
  typed: string;
  /** The expanded prompt (the user row's `sentText`, and exactly what the model receives). */
  message: string;
  images: ImageContent[];
  /** The chips that were sent, for the user row. */
  attachments: AttachmentVM[];
}

export interface PreparedSend extends OutgoingPrompt {
  /** Pasted content was cut to the budget. */
  truncated: boolean;
  /** The tray items this message consumes (identity is checked on commit). */
  readonly items: readonly Item[];
}

export interface TrayDeps {
  cwd: string;
  ide: IdeContext;
  apply(deltas: UiDelta[]): void;
  current(): ChatSnapshot;
  newId(): AttachmentId;
  logger: Logger;
}

export function selectionPayload(selection: IdeSelection): Extract<TrayPayload, { kind: "selection" }> {
  const payload: Extract<TrayPayload, { kind: "selection" }> = {
    kind: "selection",
    abs: selection.abs,
    range: { start: selection.start, end: Math.max(selection.start, selection.end) },
    text: selection.text,
  };
  if (selection.languageId) payload.languageId = selection.languageId;
  return payload;
}

export class Tray {
  private items: Item[] = [];
  /** Editor facts that were sent or dismissed, by key, until the editor moves on. */
  private readonly suppressed: { selection?: string; activeFile?: string } = {};
  /** Sent messages whose user row has not arrived yet. */
  private pendingRows: OutgoingPrompt[] = [];
  private readonly unsubscribe: Unsubscribe;
  private disposed = false;

  constructor(private readonly deps: TrayDeps) {
    this.unsubscribe = deps.ide.onDidChange((change) => this.onIdeChange(change));
    this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.pendingRows = [];
  }

  /** The chips as the webview sees them. */
  vms(): AttachmentVM[] {
    return this.ordered().map((item) => item.vm);
  }

  /** Images the tray still refers to: its chips, and those of sent messages whose user row has not arrived. */
  imageIds(): string[] {
    const chips = [...this.items.map((item) => item.vm), ...this.pendingRows.flatMap((row) => row.attachments)];
    return chips.flatMap((chip) => (chip.image ? [chip.image.id] : []));
  }

  /** Token budget of pasted content for the current context window. */
  budget(): number {
    const snap = this.deps.current();
    const window = snap.context?.window ?? snap.model?.contextWindow ?? PI_DEFAULT_CONTEXT_WINDOW;
    return pasteBudgetTokens(window, snap.context?.tokens ?? null);
  }

  // ---------------------------------------------------------------------------------------------
  // Live chips
  // ---------------------------------------------------------------------------------------------

  private onIdeChange(_change: IdeChange): void {
    this.refresh();
  }

  /** Re-reads the editor and updates the live chips. */
  refresh(): void {
    if (this.disposed) return;
    if (this.trySync()) this.publish();
  }

  /** `syncLive`, with a failing editor adapter logged instead of thrown. */
  private trySync(): boolean {
    try {
      return this.syncLive();
    } catch (error) {
      this.deps.logger.warn("reading the editor context failed", error);
      return false;
    }
  }

  private syncLive(): boolean {
    const ide = this.deps.ide;
    const settings = ide.settings();
    const selection = ide.selection();
    const selectionState = selectionChipState(
      settings.attachSelection,
      selection,
      settings.selectionAutoMaxTokens,
      this.budget(),
    );
    const selected = selection && selectionState ? selectionPayload(selection) : undefined;
    let changed = this.syncOne("selection", selected, selectionState);

    const active = ide.activeFile();
    const fileState = activeFileChipState(settings.attachActiveFile);
    const file: TrayPayload | undefined = active && fileState ? { kind: "file", abs: active.abs } : undefined;
    changed = this.syncOne("activeFile", file, fileState) || changed;
    return changed;
  }

  private syncOne(live: Live, payload: TrayPayload | undefined, state: "on" | "suggested" | undefined): boolean {
    const key = payload ? payloadKey(payload) : undefined;
    if (this.suppressed[live] !== undefined && this.suppressed[live] !== key) delete this.suppressed[live];
    const index = this.items.findIndex((item) => item.live === live);
    const current = index === -1 ? undefined : this.items[index];
    const others = this.items.filter((item) => item.live !== live);
    const path = payload ? payloadPath(payload) : undefined;
    const blocked =
      !payload ||
      !state ||
      key === this.suppressed[live] ||
      others.some((item) => item.key === key) ||
      (live === "activeFile" && others.some((item) => payloadPath(item.payload) === path));
    if (blocked || !payload || !state || key === undefined) {
      if (!current) return false;
      this.items.splice(index, 1);
      return true;
    }
    if (current && current.key === key && current.state === state) return false;
    const item = this.makeItem(current?.id ?? this.deps.newId(), payload, state, "auto", live);
    if (current) this.items[index] = item;
    else this.items.push(item);
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // Intents
  // ---------------------------------------------------------------------------------------------

  /** Adds a chip (or turns the existing one with the same key on and pins it). Returns its id. */
  add(payload: TrayPayload, origin: "auto" | "user" = "user"): AttachmentId {
    const key = payloadKey(payload);
    const index = this.items.findIndex((item) => item.key === key);
    let id: AttachmentId;
    if (index !== -1) {
      const existing = this.items[index] as Item;
      id = existing.id;
      this.items[index] = this.makeItem(id, payload, "on", origin === "user" ? "user" : existing.origin);
    } else {
      id = this.deps.newId();
      this.items.push(this.makeItem(id, payload, "on", origin));
    }
    this.trySync();
    this.publish();
    return id;
  }

  /** Turns a chip on or back into a suggestion. A live chip stops following the editor. */
  set(id: AttachmentId, state: "on" | "suggested"): boolean {
    const index = this.items.findIndex((item) => item.id === id);
    const item = this.items[index];
    if (!item) return false;
    this.items[index] = this.makeItem(item.id, item.payload, state, item.origin);
    this.publish();
    return true;
  }

  /**
   * Removes a chip. A dismissed editor fact is not offered again until the editor moves on — also when the chip was
   * pinned by `set` and no longer follows the editor (suppressed by payload kind, as `commit` does).
   */
  remove(id: AttachmentId): boolean {
    const index = this.items.findIndex((item) => item.id === id);
    const item = this.items[index];
    if (!item) return false;
    if (item.live) this.suppressed[item.live] = item.key;
    if (item.payload.kind === "selection") this.suppressed.selection = item.key;
    if (item.payload.kind === "file" && !item.payload.range) this.suppressed.activeFile = item.key;
    this.items.splice(index, 1);
    this.trySync();
    this.publish();
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------------------------

  /** The message for `typed` with every `on` chip expanded, or undefined when nothing is attached. */
  prepare(typed: string): PreparedSend | undefined {
    const sending = this.ordered().filter((item) => item.state === "on");
    if (sending.length === 0) return undefined;
    const expanded = expandPrompt({
      typed,
      payloads: sending.map((item) => item.payload),
      cwd: this.deps.cwd,
      budgetTokens: this.budget(),
    });
    return {
      typed,
      message: expanded.message,
      images: expanded.images,
      truncated: expanded.truncated,
      attachments: sending.map((item) => ({ ...item.vm, state: "on" as const })),
      items: sending,
    };
  }

  /** The message was accepted: its chips leave the tray and their editor facts are not offered again. */
  commit(prepared: PreparedSend): void {
    for (const item of prepared.items) {
      const index = this.items.indexOf(item);
      if (index === -1) continue;
      if (item.payload.kind === "selection") this.suppressed.selection = item.key;
      if (item.payload.kind === "file" && !item.payload.range) this.suppressed.activeFile = item.key;
      this.items.splice(index, 1);
    }
    this.trySync();
    this.publish();
  }

  /** Remembers a message about to be sent, so its user row gets the chips (see `userRowPatch`). */
  expectRow(outgoing: OutgoingPrompt): void {
    this.pendingRows.push(outgoing);
    if (this.pendingRows.length > 20) this.pendingRows = this.pendingRows.slice(-20);
  }

  /** The message was not accepted. */
  forgetRow(outgoing: OutgoingPrompt): void {
    const index = this.pendingRows.indexOf(outgoing);
    if (index !== -1) this.pendingRows.splice(index, 1);
  }

  /**
   * A user row appeared. When it is a message sent with attachments, returns the patch that records the chips and
   * what the user typed (`sentText` already holds the expanded text, straight from Pi).
   */
  userRowPatch(row: UserRowVM): RowPatch | undefined {
    const index = this.pendingRows.findIndex((pending) => pending.message === row.sentText);
    if (index === -1) return undefined;
    const [pending] = this.pendingRows.splice(index, 1);
    if (!pending) return undefined;
    const patch: { attachments: AttachmentVM[]; text?: string } = { attachments: pending.attachments };
    if (row.text !== pending.typed) patch.text = pending.typed;
    return patch;
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private ordered(): Item[] {
    return [...this.items.filter((item) => item.state === "on"), ...this.items.filter((i) => i.state !== "on")];
  }

  private makeItem(
    id: AttachmentId,
    payload: TrayPayload,
    state: "on" | "suggested",
    origin: "auto" | "user",
    live?: Live,
  ): Item {
    const vm = attachmentVM(id, payload, state, origin, this.deps.cwd);
    const item: Item = { id, payload, key: payloadKey(payload), state, origin, vm };
    return live ? { ...item, live } : item;
  }

  private publish(): void {
    if (this.disposed) return;
    const next = this.vms();
    if (JSON.stringify(next) === JSON.stringify(this.deps.current().tray)) return;
    this.deps.apply([{ t: "set", key: "tray", value: next }]);
  }
}

/** What the chat session offers the attachment intents beyond `SessionContext`. */
export interface TrayHost {
  readonly tray: Tray;
  readonly ide: IdeContext;
  send(text: string, delivery: SendDelivery, outgoing?: OutgoingPrompt): Promise<IntentResult<"send">>;
}

/** The session behind an intent context, when it has a tray. */
export function asTrayHost<T extends object>(ctx: T): (T & TrayHost) | undefined {
  const candidate = ctx as Partial<TrayHost>;
  return candidate.tray instanceof Tray && candidate.ide !== undefined ? (ctx as T & TrayHost) : undefined;
}
