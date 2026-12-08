// Checkpoints, the session tree and plan completion for one chat: the logic behind the `rewind`, `fork`,
// `branch.switch`, `tree.navigate`, `label.set`, `plan.resolve`, `retry`, `approval.openDiff`, `open.diff` and
// `dialog.openInEditor` intents, plus the hooks the chat session calls (docs/design/core.md §6–8).
//
//   onGate        a gate arrived (new or re-issued): what an earlier revision prepared for the call is void
//   beforeAllow   the approval engine is about to allow an edit / write: snapshot the file first
//   onPiEvent     the recorder follows tool calls; a new run removes the plan card
//   onProcessExit the process is gone: prepared snapshots are dropped
//   decorate      rows built from the session file get their checkpoint (`UserRowVM.checkpoint`)
//   afterPage     rows added by paging get their checkpoint and branch pager
//   afterRun      after a run settled and was reconciled: plan card, checkpoints, branch pagers
//   onApprovals   the approval list changed: close the diff editors of proposals decided elsewhere

import path from "node:path";
import type { JournalRecord, RestoreConflict } from "@shared/checkpoint";
import type { BridgeOp, BridgeOpName, BridgeOpResultMap } from "@shared/protocol/bridge";
import type { EntryId, PermissionMode, ToolCallId } from "@shared/protocol/common";
import type { UiDelta } from "@shared/protocol/delta";
import type {
  ApprovalDecision,
  PlanAction,
  ReplyError,
  RewindTarget,
  SendDelivery,
  SummarizeMode,
} from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import type { SessionEntry, SessionTreeNode } from "@shared/protocol/pi-rpc";
import type {
  ApprovalId,
  ApprovalVM,
  AssistantRowVM,
  ChatSnapshot,
  DialogId,
  RowId,
  RowVM,
  UserRowVM,
} from "@shared/protocol/viewmodel";
import { displayPath, type FileOps, nodeFileOps } from "../../checkpoint/files";
import { CheckpointRecorder } from "../../checkpoint/recorder";
import {
  checkpointAt,
  findChange,
  type OtherSessionChanges,
  restoreFiles,
  sameCheckpoint,
} from "../../checkpoint/restore";
import {
  BridgeNotReadyError,
  BridgeOpError,
  type CheckpointStore,
  type DiffDecision,
  type DiffRequest,
  type IntentResult,
  type PendingGate,
  type PiConnection,
  type RewindConflictChoice,
  type RewindScopeChoice,
  type SessionDeps,
  type Unsubscribe,
} from "../../ports";
import type { Approvals, ResolveResult } from "../approvals";
import type { Clock } from "../clock";
import type { ExtUi } from "../extui";
import { userSiblingIndex } from "../siblings";
import type { Transcript } from "../transcript";
import { done, errorReply, type Failure, fail } from "./context";

/** The visible message that starts carrying out a plan. English: the model reads it. */
export const EXECUTE_PLAN_TEXT = "Implement the plan.";
/** The visible message that asks the model to go on after its output was cut off. */
export const CONTINUE_TEXT = "Continue.";

/** Delay before checkpoints are recomputed after the journal changed. */
const REFRESH_DELAY_MS = 150;

/** What the history needs from the chat session (ChatSessionImpl implements it). */
export interface HistoryHost {
  readonly key: string;
  readonly cwd: string;
  readonly busy: boolean;
  readonly deps: SessionDeps;
  readonly transcript: Pick<Transcript, "addNotice" | "getTool" | "patchTool">;
  readonly approvals: Pick<Approvals, "pendingGate" | "pendingVM" | "resolve">;
  readonly extui: Pick<ExtUi, "answerValue">;
  current(): ChatSnapshot;
  connection(): PiConnection | undefined;
  ready(): Promise<{ ok: true; connection: PiConnection } | { ok: false; error: ReplyError }>;
  send(text: string, delivery: SendDelivery): Promise<IntentResult<"send">>;
  setMode(mode: PermissionMode): Promise<IntentResult<"mode.set">>;
  uiAction(action: UiAction): void;
  applyDeltas(deltas: UiDelta[]): void;
  bridgeOp<N extends BridgeOpName>(op: Extract<BridgeOp, { name: N }>): Promise<BridgeOpResultMap[N]>;
  /** Resolves when the session updates queued so far (reloads after navigation, a session switch) have run. */
  settled(): Promise<void>;
}

export interface HistoryOptions {
  clock: Clock;
  fs?: FileOps;
}

type NavigateOp = Extract<BridgeOp, { name: "navigate" }>;

export class SessionHistory {
  readonly recorder: CheckpointRecorder | undefined;
  private readonly store: CheckpointStore | undefined;
  private readonly fs: FileOps;
  private readonly clock: Clock;
  /** Navigations started here that put their own draft back (the tree event's editor text is ignored). */
  private quietNavigations = 0;
  /** The session has (or may have) sibling branches: keep the branch pagers of new rows up to date. */
  private branchy = false;
  private readonly openDiffs = new Map<ApprovalId, { key: string; rev: number }>();
  /** The user's version of a proposal being allowed right now, by tool call: its checkpoint expects that text. */
  private readonly allowing = new Map<ToolCallId, { rev: number; content: string }>();
  /** The user's version of each proposal allowed with one, by tool call, until the call ends (see `afterGate`). */
  private readonly allowedVersions = new Map<ToolCallId, { rev: number; content: string }>();
  private readonly unsubscribe: Unsubscribe | undefined;
  private refreshTimer: unknown;
  private disposed = false;

  constructor(
    private readonly host: HistoryHost,
    options: HistoryOptions,
  ) {
    this.clock = options.clock;
    this.fs = options.fs ?? nodeFileOps;
    const store = host.deps.checkpoints?.forCwd(host.cwd);
    this.store = store;
    if (store) {
      this.recorder = new CheckpointRecorder({
        store,
        fs: this.fs,
        logger: host.deps.logger,
        now: () => this.clock.now(),
        sessionId: () => host.current().session?.id,
        enabled: () => host.deps.getConfig().checkpointsEnabled,
      });
      this.unsubscribe = store.onDidChange(() => this.scheduleRefresh());
      // Records from earlier windows: load them, then show the checkpoints of the rows already on screen.
      this.scheduleRefresh();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    if (this.refreshTimer !== undefined) this.clock.clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    for (const { key } of this.openDiffs.values()) this.host.deps.actions.closeDiff?.(key);
    this.openDiffs.clear();
  }

  // ---------------------------------------------------------------------------------------------
  // Hooks called by the chat session
  // ---------------------------------------------------------------------------------------------

  /** True while a navigation started here runs: the session must not put the tree event's text in the composer. */
  get ownsNavigation(): boolean {
    return this.quietNavigations > 0;
  }

  /**
   * A gate arrived. When it is re-issued (the file changed after the preview), the snapshot taken for the earlier
   * revision no longer describes the file: drop it. The call is checkpointed again if this revision is allowed.
   */
  onGate(gate: PendingGate): void {
    this.recorder?.discard(gate.request.toolCallId);
  }

  /**
   * The approval engine handled a gate. When it is a call asked again after the user allowed their own version of
   * its proposal (the file changed before the bridge could apply it, so `expect` did not match), that version is
   * shown again in the diff editor, against the file as it is now, instead of being lost (core.md §6.4).
   */
  afterGate(gate: PendingGate): void {
    const request = gate.request;
    const kept = this.allowedVersions.get(request.toolCallId);
    if (!kept || request.rev <= kept.rev) return;
    this.allowedVersions.delete(request.toolCallId);
    const id = this.host.transcript.getTool(request.toolCallId)?.call.approvalId;
    if (id === undefined || !this.host.approvals.pendingVM(id)) return;
    void this.openApprovalDiff(id, kept.content).then((result) => {
      if (!result.ok) this.host.deps.logger.warn(`showing the user's version of ${id} again failed`, result.error);
    });
  }

  /** The approval engine is about to allow a call. Resolves once the file it changes is saved. */
  beforeAllow(gate: PendingGate): Promise<void> | undefined {
    const recorder = this.recorder;
    const request = gate.request;
    if (!recorder || (request.tool !== "edit" && request.tool !== "write")) return undefined;
    if (!this.host.deps.getConfig().checkpointsEnabled) {
      recorder.discard(request.toolCallId);
      return undefined;
    }
    // Stop or an abort while the file is being saved: the allow is never delivered, so nothing may be kept.
    const edited = this.allowing.get(request.toolCallId);
    const content = edited !== undefined && edited.rev === request.rev ? edited.content : undefined;
    return recorder.beforeAllow(request, () => gate.pending, content !== undefined ? { content } : {});
  }

  onPiEvent(event: { type: string }): void {
    this.recorder?.onEvent(event as never);
    if (event.type === "tool_execution_end") {
      this.allowedVersions.delete(String((event as { toolCallId?: unknown }).toolCallId));
    } else if (event.type === "agent_settled") {
      this.allowedVersions.clear();
    }
    if (event.type === "agent_start" && this.host.current().plan) this.host.applyDeltas([{ t: "unset", key: "plan" }]);
  }

  /** The Pi process exited: calls that were allowed but never reported an end will not run. */
  onProcessExit(): void {
    this.recorder?.reset();
    this.allowedVersions.clear();
  }

  /** The user ran `!cmd`: its changes cannot be rewound. */
  noteUserShell(): void {
    this.recorder?.noteShell("bash");
  }

  /** The policy allowed an agent's shell call as read-only: it does not make the checkpoint incomplete. */
  noteReadOnlyShell(toolCallId: ToolCallId): void {
    this.recorder?.noteReadOnlyShell(toolCallId);
  }

  /** The session tree moved (our navigation or someone else's). */
  noteTreeMoved(): void {
    this.branchy = true;
  }

  onModeChanged(mode: PermissionMode): void {
    if (mode !== "plan" && this.host.current().plan) this.host.applyDeltas([{ t: "unset", key: "plan" }]);
  }

  /** Rows rebuilt from the session file: give user rows their checkpoints (synchronously, from the cache). */
  decorate(rows: RowVM[]): void {
    const records = this.store?.cachedRecords() ?? [];
    for (const row of rows) {
      if (row.kind !== "user") continue;
      if (row.branch) this.branchy = true;
      const vm = row.ts === undefined || records.length === 0 ? undefined : checkpointAt(records, row.ts);
      if (vm) row.checkpoint = vm;
      else delete row.checkpoint;
    }
  }

  /** After a reload: pick up journal records written meanwhile. */
  afterLoad(): void {
    this.scheduleRefresh();
  }

  /**
   * Older rows were paged in (`rows.loadBefore`). They were decorated when the session was loaded, so their
   * checkpoints and branch pagers may be out of date: fix them at once from the cached journal, then from the disk
   * and Pi's tree.
   */
  afterPage(): void {
    if (this.disposed) return;
    const records = this.store?.cachedRecords() ?? [];
    // An empty cache may just not be read yet: leave the rows to the refresh below.
    if (records.length > 0) this.applyCheckpoints(records);
    void this.refreshCheckpoints()
      .then(() => this.refreshBranches())
      .catch((error: unknown) => this.host.deps.logger.warn("updating paged rows failed", error));
  }

  /** A run settled and its entries were reconciled. */
  async afterRun(): Promise<void> {
    this.publishPlan();
    await this.refreshCheckpoints();
    await this.refreshBranches();
  }

  onApprovals(): void {
    for (const [id, open] of [...this.openDiffs]) {
      const vm = this.host.approvals.pendingVM(id);
      if (vm && vm.rev === open.rev) continue;
      // Recomputed while its editor was open (the file changed): the same editor shows the new proposal.
      if (vm && this.refreshApprovalDiff(id, open.key)) continue;
      this.openDiffs.delete(id);
      this.host.deps.actions.closeDiff?.(open.key);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Checkpoints and branch pagers on user rows
  // ---------------------------------------------------------------------------------------------

  private scheduleRefresh(): void {
    if (this.disposed || !this.store || this.refreshTimer !== undefined) return;
    this.refreshTimer = this.clock.setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshCheckpoints().catch((error: unknown) =>
        this.host.deps.logger.warn("updating checkpoints failed", error),
      );
    }, REFRESH_DELAY_MS);
  }

  async refreshCheckpoints(): Promise<void> {
    const store = this.store;
    if (!store || this.disposed) return;
    await this.recorder?.flushed();
    const records = await store.records();
    if (this.disposed) return;
    this.applyCheckpoints(records);
  }

  /** Patches the checkpoint of every loaded user row that differs from what `records` say. */
  private applyCheckpoints(records: readonly JournalRecord[]): void {
    const deltas: UiDelta[] = [];
    for (const row of this.host.current().rows) {
      if (row.kind !== "user") continue;
      const vm = row.ts === undefined ? undefined : checkpointAt(records, row.ts);
      if (sameCheckpoint(vm, row.checkpoint)) continue;
      deltas.push(
        vm
          ? { t: "row.patch", id: row.id, patch: { checkpoint: vm } }
          : { t: "row.patch", id: row.id, patch: {}, clear: ["checkpoint"] },
      );
    }
    if (deltas.length > 0) this.host.applyDeltas(deltas);
  }

  /** Sibling counts of the user rows on screen, from Pi's tree (only once branches can exist). */
  private async refreshBranches(): Promise<void> {
    if (!this.branchy) return;
    const connection = this.host.connection();
    if (!connection) return;
    let tree: SessionTreeNode[];
    try {
      tree = (await connection.request("get_tree", {})).tree;
    } catch (error) {
      this.host.deps.logger.warn("get_tree failed", error);
      return;
    }
    const siblings = userSiblings(tree);
    const deltas: UiDelta[] = [];
    for (const row of this.host.current().rows) {
      if (row.kind !== "user" || row.entryId === undefined) continue;
      const branch = siblings.get(row.entryId);
      const same =
        branch === undefined
          ? row.branch === undefined
          : row.branch?.index === branch.index && row.branch.count === branch.count;
      if (same) continue;
      deltas.push(
        branch
          ? { t: "row.patch", id: row.id, patch: { branch } }
          : { t: "row.patch", id: row.id, patch: {}, clear: ["branch"] },
      );
    }
    if (deltas.length > 0) this.host.applyDeltas(deltas);
  }

  // ---------------------------------------------------------------------------------------------
  // Rewind, fork, tree
  // ---------------------------------------------------------------------------------------------

  private findRow(rowId: RowId): RowVM | undefined {
    return this.host.current().rows.find((row) => row.id === rowId);
  }

  private userRow(rowId: RowId): UserRowVM | Failure {
    const row = this.findRow(rowId);
    if (!row) return fail("notFound", `row ${rowId} is not loaded`);
    if (row.kind !== "user") return fail("invalid", `row ${rowId} is not a user message`);
    return row;
  }

  private idle(what: string): Failure | undefined {
    return this.host.busy ? fail("busy", `${what} is only possible while the agent is idle`) : undefined;
  }

  async rewind(rowId: RowId, what: RewindTarget): Promise<IntentResult<"rewind">> {
    const row = this.userRow(rowId);
    if ("ok" in row) return row;
    const busy = this.idle("rewind");
    if (busy) return busy;
    let restoredFiles = 0;
    let conflicts: string[] = [];
    if (what === "code" || what === "both") {
      const code = await this.rewindCode(row);
      if ("ok" in code) return code;
      if (code.cancelled) return { ok: true, data: { restoredFiles: 0, conflicts: [], cancelled: true } };
      restoredFiles = code.restored;
      conflicts = code.conflicts;
    }
    if (what === "conversation" || what === "both") {
      const conversation = await this.rewindConversation(row);
      if (!conversation.ok) return conversation;
      if (conversation.data.cancelled) return { ok: true, data: { restoredFiles, conflicts, cancelled: true } };
    }
    return { ok: true, data: { restoredFiles, conflicts, cancelled: false } };
  }

  private async rewindCode(
    row: UserRowVM,
  ): Promise<{ restored: number; conflicts: string[]; cancelled: boolean } | Failure> {
    const store = this.store;
    if (!store) return fail("failed", "checkpoints are not available");
    if (row.ts === undefined) return fail("notFound", "the message has no time to rewind to");
    await this.recorder?.flushed();
    const outcome = await restoreFiles(
      {
        store,
        fs: this.fs,
        logger: this.host.deps.logger,
        now: () => this.clock.now(),
        newId: () => this.host.deps.randomHex(8),
      },
      {
        sessionId: this.host.current().session?.id ?? "",
        fromTs: row.ts,
        decide: (found) => this.decideConflicts(found),
        decideScope: (others) => this.decideScope(others),
      },
    );
    if (outcome.cancelled) return { restored: 0, conflicts: [], cancelled: true };
    const cwd = this.host.cwd;
    const conflicts = [...outcome.conflicts, ...outcome.failed.map((f) => f.path)].map((p) => displayPath(p, cwd));
    for (const failure of outcome.failed) {
      this.host.deps.logger.warn(`rewind: ${failure.path} was not restored: ${failure.error}`);
    }
    if (outcome.restored.length > 0) this.host.transcript.addNotice("rewound", { files: outcome.restored.length });
    if (conflicts.length > 0) {
      this.host.uiAction({
        t: "toast",
        toast: {
          level: "warning",
          code: "rewindConflicts",
          params: { files: conflicts.length },
          text: conflicts.join("\n"),
          sticky: true,
        },
      });
    } else if (outcome.restored.length > 0) {
      this.host.uiAction({
        t: "toast",
        toast: { level: "info", code: "rewound", params: { files: outcome.restored.length } },
      });
    }
    // Binary or over the size limit right now: overwriting them could not be undone, so they were left alone.
    const unsafe = outcome.unsafe.map((p) => displayPath(p, cwd));
    if (unsafe.length > 0) {
      this.host.deps.logger.warn(`rewind: left alone (cannot be restored safely): ${unsafe.join(", ")}`);
      try {
        this.host.deps.actions.reportRewindUnsafe?.(unsafe);
      } catch (error) {
        this.host.deps.logger.warn("reporting files a rewind left alone failed", error);
      }
    }
    await this.refreshCheckpoints();
    return { restored: outcome.restored.length, conflicts: [...conflicts, ...unsafe], cancelled: false };
  }

  private async decideConflicts(conflicts: RestoreConflict[]): Promise<RewindConflictChoice> {
    const actions = this.host.deps.actions;
    if (!actions.confirmRewindConflicts) return "skip";
    try {
      return await actions.confirmRewindConflicts(conflicts.map((c) => displayPath(c.path, this.host.cwd)));
    } catch (error) {
      this.host.deps.logger.warn("asking about rewind conflicts failed", error);
      return "cancel";
    }
  }

  /** The rewind would also undo other chats' changes: ask, or keep to this chat's when nobody can be asked. */
  private async decideScope(others: OtherSessionChanges): Promise<RewindScopeChoice> {
    const actions = this.host.deps.actions;
    if (!actions.confirmRewindOtherChats) return "thisChat";
    try {
      return await actions.confirmRewindOtherChats({
        cwd: this.host.cwd,
        files: others.files.map((p) => displayPath(p, this.host.cwd)),
        sessionIds: others.sessionIds,
      });
    } catch (error) {
      this.host.deps.logger.warn("asking about other chats' changes failed", error);
      return "cancel";
    }
  }

  private async rewindConversation(row: UserRowVM): Promise<IntentResult<"tree.navigate">> {
    if (row.entryId === undefined) return fail("notFound", "the message is not in the session file yet");
    // Navigating to a user message moves the leaf to the entry before it (Pi's own rule).
    const result = await this.navigate({ name: "navigate", targetId: row.entryId }, true);
    if (!result.ok || result.data.cancelled) return result;
    this.host.uiAction({ t: "setDraft", text: row.text });
    return result;
  }

  /** Runs a navigation op and waits for the reload it causes. `quiet`: the caller sets the draft itself. */
  private async navigate(op: NavigateOp, quiet: boolean): Promise<IntentResult<"tree.navigate">> {
    if (quiet) this.quietNavigations += 1;
    try {
      const result = await this.host.bridgeOp(op);
      this.branchy = true;
      await this.host.settled();
      return { ok: true, data: { cancelled: result.cancelled } };
    } catch (error) {
      return bridgeFailure(error);
    } finally {
      if (quiet) this.quietNavigations -= 1;
    }
  }

  async fork(rowId: RowId): Promise<IntentResult<"fork">> {
    const row = this.userRow(rowId);
    if ("ok" in row) return row;
    if (row.entryId === undefined) return fail("notFound", "the message is not in the session file yet");
    return this.forkEntry(row.entryId, row.text);
  }

  /**
   * RPC `fork` from a user message entry (loaded as a row or not): a new session with the history before it; the
   * message's text comes back as the draft.
   */
  async forkEntry(entryId: EntryId, typed?: string): Promise<IntentResult<"fork.entry">> {
    const busy = this.idle("fork");
    if (busy) return busy;
    const ready = await this.host.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    const parent = this.host.current().session;
    let result: { text?: string; cancelled: boolean };
    try {
      result = await ready.connection.request("fork", { entryId });
    } catch (error) {
      return errorReply(error);
    }
    if (result.cancelled) return { ok: true, data: { cancelled: true } };
    // The new session's hello queued a full reload; wait for it before adding to the transcript.
    await this.host.settled();
    if (parent) this.host.transcript.addNotice("forked", { parent: parent.name ?? parent.id });
    const draft = typed ?? result.text;
    if (draft !== undefined && draft !== "") this.host.uiAction({ t: "setDraft", text: draft });
    return { ok: true, data: { cancelled: false } };
  }

  async switchBranch(rowId: RowId, index: number): Promise<IntentResult<"branch.switch">> {
    const row = this.userRow(rowId);
    if ("ok" in row) return row;
    const busy = this.idle("switching branches");
    if (busy) return busy;
    if (row.entryId === undefined) return fail("notFound", "the message is not in the session file yet");
    const ready = await this.host.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    let tree: SessionTreeNode[];
    try {
      tree = (await ready.connection.request("get_tree", {})).tree;
    } catch (error) {
      return errorReply(error);
    }
    const target = siblingAt(tree, row.entryId, index);
    if (!target) return fail("notFound", `branch ${index} does not exist`);
    if (target.entry.id === row.entryId) return { ok: true, data: { cancelled: false } };
    const leaf = latestLeaf(target);
    return this.navigate({ name: "navigate", targetId: leaf.id }, true);
  }

  async navigateTree(
    entryId: EntryId,
    summarize: SummarizeMode,
    instructions: string | undefined,
  ): Promise<IntentResult<"tree.navigate">> {
    const busy = this.idle("tree navigation");
    if (busy) return busy;
    const custom = instructions?.trim();
    if (summarize === "custom" && !custom) return fail("invalid", "custom summaries need instructions");
    const op: NavigateOp = { name: "navigate", targetId: entryId };
    if (summarize !== "none") op.summarize = true;
    if (summarize === "custom" && custom) op.customInstructions = custom;
    return this.navigate(op, false);
  }

  async setLabel(rowId: RowId, label: string | null): Promise<IntentResult<"label.set">> {
    const row = this.findRow(rowId);
    if (!row) return fail("notFound", `row ${rowId} is not loaded`);
    if (row.entryId === undefined) return fail("notFound", "the row is not in the session file yet");
    return this.setEntryLabel(row.entryId, label);
  }

  /** Sets or clears the label of any entry (bridge op `label`); a loaded row of that entry shows it at once. */
  async setEntryLabel(entryId: EntryId, label: string | null): Promise<IntentResult<"label.setEntry">> {
    const busy = this.idle("labelling");
    if (busy) return busy;
    const text = label?.trim() ?? "";
    try {
      await this.host.bridgeOp({ name: "label", targetId: entryId, ...(text !== "" ? { label: text } : {}) });
    } catch (error) {
      return bridgeFailure(error);
    }
    const deltas: UiDelta[] = [];
    for (const row of this.host.current().rows) {
      if (row.entryId !== entryId) continue;
      deltas.push(
        text !== ""
          ? { t: "row.patch", id: row.id, patch: { label: text } }
          : { t: "row.patch", id: row.id, patch: {}, clear: ["label"] },
      );
    }
    if (deltas.length > 0) this.host.applyDeltas(deltas);
    return done();
  }

  // ---------------------------------------------------------------------------------------------
  // Plan mode
  // ---------------------------------------------------------------------------------------------

  /** A run settled in plan mode: its final answer is offered as the plan (core.md §8). */
  private publishPlan(): void {
    const snap = this.host.current();
    if (snap.mode !== "plan" || snap.plan) return;
    let last: AssistantRowVM | undefined;
    for (let i = snap.rows.length - 1; i >= 0; i--) {
      const row = snap.rows[i];
      if (row?.kind === "user") break;
      if (row?.kind === "assistant") {
        last = row;
        break;
      }
    }
    if (last?.status !== "stop") return;
    const markdown = last.blocks
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("\n\n")
      .trim();
    if (markdown === "") return;
    this.host.applyDeltas([{ t: "set", key: "plan", value: { rowId: last.id, markdown } }]);
  }

  async resolvePlan(action: PlanAction, feedback: string | undefined): Promise<IntentResult<"plan.resolve">> {
    const busy = this.idle("acting on the plan");
    if (busy) return busy;
    const dismiss = () => {
      if (this.host.current().plan) this.host.applyDeltas([{ t: "unset", key: "plan" }]);
    };
    switch (action) {
      case "keepPlanning":
        dismiss();
        return done();
      case "revise": {
        const text = feedback?.trim() ?? "";
        if (text === "") return fail("invalid", "a revision needs feedback");
        dismiss();
        if (this.host.current().mode !== "plan") {
          const mode = await this.host.setMode("plan");
          if (!mode.ok) return mode;
        }
        const sent = await this.host.send(text, "auto");
        return sent.ok ? done() : sent;
      }
      case "execute":
      case "executeAcceptEdits": {
        const mode: PermissionMode = action === "execute" ? "ask" : "acceptEdits";
        if (!this.host.current().modes.includes(mode)) return fail("refused", `mode ${mode} is not available here`);
        dismiss();
        const switched = await this.host.setMode(mode);
        if (!switched.ok) return switched;
        const sent = await this.host.send(EXECUTE_PLAN_TEXT, "auto");
        return sent.ok ? done() : sent;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Retry
  // ---------------------------------------------------------------------------------------------

  async retry(rowId: RowId, how: "again" | "continue"): Promise<IntentResult<"retry">> {
    const rows = this.host.current().rows;
    const at = rows.findIndex((row) => row.id === rowId);
    const row = rows[at];
    if (!row) return fail("notFound", `row ${rowId} is not loaded`);
    if (row.kind !== "assistant") return fail("invalid", `row ${rowId} is not an assistant message`);
    const busy = this.idle("retrying");
    if (busy) return busy;

    if (how === "continue") {
      if (row.status !== "length") return fail("invalid", "only a reply cut off by the length limit can continue");
      const sent = await this.host.send(CONTINUE_TEXT, "auto");
      return sent.ok ? done() : sent;
    }

    if (row.status !== "error" && row.status !== "aborted")
      return fail("invalid", "only a failed reply can be retried");
    let user: UserRowVM | undefined;
    for (let i = at - 1; i >= 0; i--) {
      const candidate = rows[i];
      if (candidate?.kind === "user") {
        user = candidate;
        break;
      }
    }
    if (!user) return fail("notFound", "no request to send again");
    const text = user.sentText !== "" ? user.sentText : user.text;
    const isLast = !rows.slice(at + 1).some((r) => r.kind === "user" || r.kind === "assistant");
    if (isLast && user.entryId !== undefined) {
      // The failed turn is the latest one: go back to just before its request and send it again, so the model sees
      // the request once. The failed attempt stays in the session as a sibling branch.
      const moved = await this.navigate({ name: "navigate", targetId: user.entryId }, true);
      if (!moved.ok) return moved;
      if (moved.data.cancelled) return done();
    }
    const sent = await this.host.send(text, "auto");
    return sent.ok ? done() : sent;
  }

  // ---------------------------------------------------------------------------------------------
  // Native diff
  // ---------------------------------------------------------------------------------------------

  /** Opens the native diff of a pending approval; `edited`: the user's version to show on the right side. */
  async openApprovalDiff(id: ApprovalId, edited?: string): Promise<IntentResult<"approval.openDiff">> {
    const key = `${this.host.key}/${id}`;
    const diff = this.approvalDiffRequest(id, key);
    if ("ok" in diff) return diff;
    if (edited !== undefined) diff.request.edited = edited;
    this.openDiffs.set(id, { key, rev: diff.rev });
    try {
      await this.host.deps.actions.openDiff(diff.request);
    } catch (error) {
      this.openDiffs.delete(id);
      return errorReply(error);
    }
    return done();
  }

  /** The native diff of a pending approval's current proposal; its decisions count for this revision only. */
  private approvalDiffRequest(id: ApprovalId, key: string): { request: DiffRequest; rev: number } | Failure {
    const gate = this.host.approvals.pendingGate(id);
    const vm = this.host.approvals.pendingVM(id);
    if (!gate || !vm) return fail("notFound", `approval ${id} is not pending`);
    const preview = gate.request.preview;
    if (!preview || preview.omitted !== undefined || preview.after === undefined) {
      return fail("refused", "no diff is available for this change (no preview, too large, or binary)");
    }
    const rev = vm.rev;
    const request: DiffRequest = {
      path: preview.path,
      before: preview.before ?? null,
      after: preview.after,
      title: displayPath(preview.path, this.host.cwd),
      approvalId: id,
      key,
      onDecision: (decision) => this.decideFromEditor(id, rev, decision),
    };
    return { request, rev };
  }

  /** Puts the recomputed proposal of `id` into its open diff editor. False when that is not possible. */
  private refreshApprovalDiff(id: ApprovalId, key: string): boolean {
    const actions = this.host.deps.actions;
    if (!actions.refreshDiff) return false;
    const diff = this.approvalDiffRequest(id, key);
    if ("ok" in diff) return false;
    let refreshed = false;
    try {
      refreshed = actions.refreshDiff(diff.request);
    } catch (error) {
      this.host.deps.logger.warn(`refreshing the diff editor of ${id} failed`, error);
    }
    if (refreshed) this.openDiffs.set(id, { key, rev: diff.rev });
    return refreshed;
  }

  /**
   * Allows a pending approval. With `content` (the user's version of the proposal), the checkpoint taken before the
   * allow expects that text in the file after the call, not the agent's proposal.
   */
  private allow(
    id: ApprovalId,
    decision: "allow" | "allowRule",
    options: Parameters<Approvals["resolve"]>[2],
  ): ResolveResult {
    const gate = this.host.approvals.pendingGate(id);
    const toolCallId = gate?.request.toolCallId;
    const version =
      toolCallId !== undefined && options.content !== undefined
        ? { rev: gate?.request.rev ?? 0, content: options.content }
        : undefined;
    if (toolCallId !== undefined && version) this.allowing.set(toolCallId, version);
    try {
      const result = this.host.approvals.resolve(id, decision, options);
      if (result.ok && toolCallId !== undefined && version) this.allowedVersions.set(toolCallId, version);
      return result;
    } finally {
      if (toolCallId !== undefined) this.allowing.delete(toolCallId);
    }
  }

  /**
   * The dock's answer to an approval. Deciding in the chat or in the diff editor resolves the same approval
   * (core.md §6.2): when the proposal is open in the diff editor and the user changed it there, the allow carries
   * that version, as Accept in the editor would. So does each similar approval allowed with it.
   */
  resolveApproval(
    id: ApprovalId,
    decision: ApprovalDecision,
    options: Omit<Parameters<Approvals["resolve"]>[2], "content">,
  ): ResolveResult {
    if (decision !== "allow" && decision !== "allowRule") return this.host.approvals.resolve(id, decision, options);
    const kind = this.host.approvals.pendingVM(id)?.kind;
    if (options.similar && kind !== undefined) {
      for (const other of options.similarIds ?? []) {
        if (other === id || this.host.approvals.pendingVM(other)?.kind !== kind) continue;
        const content = this.editedVersion(other);
        if (content === undefined) continue;
        // An allow carries one call's version: this one is answered on its own, before the others.
        const result = this.allow(other, "allow", { content });
        if (!result.ok) this.host.deps.logger.warn(`allowing ${other} with the user's version failed`);
      }
    }
    const content = this.editedVersion(id);
    return this.allow(id, decision, content !== undefined ? { ...options, content } : options);
  }

  /** The user's version of a pending approval's proposal, from its open diff editor, when they changed it. */
  private editedVersion(id: ApprovalId): string | undefined {
    const open = this.openDiffs.get(id);
    const vm = this.host.approvals.pendingVM(id);
    if (!open || !vm || open.rev !== vm.rev) return undefined;
    try {
      return this.host.deps.actions.editedProposal?.(open.key);
    } catch (error) {
      this.host.deps.logger.warn(`reading the diff editor of ${id} failed`, error);
      return undefined;
    }
  }

  /** Accept / Reject in the diff editor: the same approval the dock shows. */
  private decideFromEditor(id: ApprovalId, rev: number, decision: DiffDecision): void {
    const vm: ApprovalVM | undefined = this.host.approvals.pendingVM(id);
    if (!vm || vm.rev !== rev) {
      this.host.deps.logger.info(`diff editor decision for ${id} ignored: the proposal changed or was decided`);
      return;
    }
    const result: ResolveResult = decision.accept
      ? this.allow(id, "allow", decision.content !== undefined ? { content: decision.content } : {})
      : this.host.approvals.resolve(id, "deny", {});
    if (!result.ok) this.host.deps.logger.warn(`resolving ${id} from the diff editor failed: ${result.error.message}`);
  }

  async openToolDiff(toolCallId: ToolCallId): Promise<IntentResult<"open.diff">> {
    const tool = this.host.transcript.getTool(toolCallId);
    const approvalId = tool?.call.approvalId;
    if (approvalId !== undefined && this.host.approvals.pendingVM(approvalId)) return this.openApprovalDiff(approvalId);
    const store = this.store;
    if (!store) return fail("notFound", "checkpoints are not available");
    await this.recorder?.flushed();
    const records = await store.records();
    const rowTs = tool ? this.findRow(tool.rowId)?.ts : undefined;
    const change = findChange(records, toolCallId, this.host.current().session?.id, tool?.call.t0 ?? rowTs);
    if (!change) return fail("notFound", "this change has no checkpoint");
    const before = change.pre === null ? null : await store.readBlob(change.pre);
    if (before === undefined) return fail("notFound", "the content before the change is no longer stored");
    const after = change.postHash === null ? null : await store.readBlob(change.postHash);
    if (after === undefined) return fail("notFound", "the content after the change is not stored");
    try {
      await this.host.deps.actions.openDiff({
        path: change.path,
        before: before === null ? null : Buffer.from(before).toString("utf8"),
        after: after === null ? "" : Buffer.from(after).toString("utf8"),
        title: displayPath(path.normalize(change.path), this.host.cwd),
        key: `${this.host.key}/tool/${toolCallId}`,
      });
    } catch (error) {
      return errorReply(error);
    }
    return done();
  }

  // ---------------------------------------------------------------------------------------------
  // Extension dialogs
  // ---------------------------------------------------------------------------------------------

  openDialogInEditor(id: DialogId): IntentResult<"dialog.openInEditor"> {
    const dialog = this.host.current().dialogs.find((d) => d.id === id);
    if (!dialog) return fail("notFound", `dialog ${id} is not open`);
    if (dialog.method !== "editor") return fail("invalid", "only editor dialogs open in an editor");
    if (dialog.expired) return fail("expired", `dialog ${id} timed out`);
    const actions = this.host.deps.actions;
    if (!actions.editDialogText) return fail("failed", "editing in an editor tab is not available");
    void actions.editDialogText({ title: dialog.title, text: dialog.prefill ?? "" }).then(
      (text) => {
        if (text === undefined) return;
        const answered = this.host.extui.answerValue(id, text);
        if (!answered.ok)
          this.host.deps.logger.info(`dialog ${id} was not answered from the editor: ${answered.error.message}`);
      },
      (error: unknown) => this.host.deps.logger.warn("editing a dialog's text failed", error),
    );
    return done();
  }
}

/** Maps a failed bridge op to a reply. */
function bridgeFailure(error: unknown): Failure {
  if (error instanceof BridgeNotReadyError) return fail("notReady", error.message);
  if (error instanceof BridgeOpError) return fail("failed", `${error.op}: ${error.message}`);
  return errorReply(error);
}

/** Every node of the tree with its parent in the tree (pre-order, iterative: sessions can be deep). */
function flattenTree(tree: readonly SessionTreeNode[]): {
  nodes: Map<EntryId, SessionTreeNode>;
  parents: Map<EntryId, EntryId | null>;
} {
  const nodes = new Map<EntryId, SessionTreeNode>();
  const parents = new Map<EntryId, EntryId | null>();
  const stack: { node: SessionTreeNode; parent: EntryId | null }[] = [...tree]
    .reverse()
    .map((node) => ({ node, parent: null }));
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || nodes.has(item.node.entry.id)) continue;
    nodes.set(item.node.entry.id, item.node);
    parents.set(item.node.entry.id, item.parent);
    for (let i = item.node.children.length - 1; i >= 0; i--) {
      const child = item.node.children[i];
      if (child) stack.push({ node: child, parent: item.node.entry.id });
    }
  }
  return { nodes, parents };
}

function treeSiblings(tree: readonly SessionTreeNode[]) {
  const { nodes, parents } = flattenTree(tree);
  const entries = [...nodes.values()].map((node) => node.entry);
  return { nodes, index: userSiblingIndex(entries, (entry) => parents.get(entry.id) ?? null) };
}

/**
 * For every user message in the tree with siblings: its 1-based position among the user messages that follow the
 * same message (entries in between that are not messages, such as model changes, do not count; `siblings.ts`).
 */
export function userSiblings(tree: readonly SessionTreeNode[]): Map<EntryId, { index: number; count: number }> {
  const out = new Map<EntryId, { index: number; count: number }>();
  for (const [id, info] of treeSiblings(tree).index) out.set(id, { index: info.index, count: info.count });
  return out;
}

/** The `index`-th (1-based) user message among the siblings of `entryId` (itself when it has none). */
export function siblingAt(
  tree: readonly SessionTreeNode[],
  entryId: EntryId,
  index: number,
): SessionTreeNode | undefined {
  const { nodes, index: siblings } = treeSiblings(tree);
  const group = siblings.get(entryId)?.group ?? (nodes.has(entryId) ? [entryId] : []);
  const id = group[index - 1];
  return id === undefined ? undefined : nodes.get(id);
}

/** The most recently written leaf below a node: where its branch currently ends. */
export function latestLeaf(node: SessionTreeNode): SessionEntry {
  let best: { entry: SessionEntry; ts: number; order: number } | undefined;
  let order = 0;
  const stack: SessionTreeNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    order += 1;
    if (current.children.length === 0) {
      const ts = Date.parse(current.entry.timestamp);
      const score = Number.isFinite(ts) ? ts : 0;
      if (!best || score > best.ts || (score === best.ts && order > best.order)) {
        best = { entry: current.entry, ts: score, order };
      }
    }
    for (const child of current.children) stack.push(child);
  }
  return best?.entry ?? node.entry;
}
