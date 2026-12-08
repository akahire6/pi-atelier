// Approval of gated tool calls (docs/design/core.md §5).
//
// For each gate from the bridge: build an `ApprovalRequest`, run the pure `decide()` with the current mode,
// the rules and workspace trust, and answer at once on allow / deny. Otherwise publish an `ApprovalVM` in the
// approval dock and wait for `approval.resolve`. Mode and rule changes re-evaluate what is still waiting.
//
// Every decision gets one line in the log (`approval: …`): who decided (policy, a rule, the user), the decision code,
// how long the user took, and what the call was. Calls the bridge allows on its own (built-in reads inside the
// workspace) never reach the host and are not logged. Shell lines and paths go through `logText` (credentials hidden,
// invisible characters shown); URLs lose their query; MCP and other tools are logged by name only, and the user's
// feedback text never, because tool arguments and feedback may hold file contents or prompts.

import {
  type ApprovalFlags,
  type ApprovalRequest,
  type ApprovalRule,
  createApprovalRequest,
  DEFAULT_PROTECTED_GLOBS,
  type Decision,
  type DecisionCode,
  decide,
  escapeGlob,
  mayChangeDisk,
  normalizePath,
  type PathContext as PolicyPathContext,
  READ_PATH_TOOLS,
  type RuleMatcher,
  type RuleSuggestion,
  readToolPath,
  splitBashCommand,
  suggestRules,
  type ToolAnnotations,
  toRule,
  userRejectedReason,
} from "@shared/approval";
import type { ToolHints } from "@shared/protocol/bridge";
import type { PermissionMode, ToolCallId } from "@shared/protocol/common";
import type { ApprovalDecision, ReplyError } from "@shared/protocol/intents";
import type {
  ApprovalId,
  ApprovalKind,
  ApprovalReason,
  ApprovalVM,
  DeniedVM,
  DiffVM,
  SuggestedRuleVM,
} from "@shared/protocol/viewmodel";
import type { FsView } from "@shared/treeScan";
import { logText, logUrl } from "../logText";
import type { Logger, PendingGate, Unsubscribe } from "../ports";
import { safeJson } from "./bodies";
import type { Clock } from "./clock";
import { diffContents, diffMeta, diffSummary, opaqueDiff } from "./diffs";
import type { RuleStore } from "./rules";
import { fileRef, oneLine, type PathContext } from "./tools";
import type { Transcript } from "./transcript";

/** Pages a run may open without asking from search results and user messages (security audit A-14). */
export const SEEN_URL_FETCHES_PER_RUN = 20;

/** Arguments shown in the dock for MCP and other tools are cut here; the tool card has the full text. */
const DOCK_ARGS_MAX_CHARS = 4 * 1024;

/**
 * Always-confirm paths (core.md §5): the shared defaults (`.git/`, `.env`, `.pi/` — which covers `~/.pi/agent` —,
 * `.vscode/`, `.ssh/`, …) plus what only the host knows: the user's VS Code settings and extension folders
 * below `home`, workspace files (they carry settings and tasks), `.env*` (`.envrc` runs code) and a `.git` file.
 */
export function hostProtectedGlobs(home: string): string[] {
  const h = escapeGlob(normalizePath(home)).replace(/\/+$/, "");
  return [
    ...DEFAULT_PROTECTED_GLOBS,
    "**/.git",
    "**/.env*",
    "**/*.code-workspace",
    `${h}/.vscode*/**`,
    `${h}/Library/Application Support/Code*/User/**`,
    `${h}/Library/Application Support/VSCodium*/User/**`,
    `${h}/.config/Code*/User/**`,
    `${h}/.config/VSCodium*/User/**`,
    `${h}/AppData/Roaming/Code*/User/**`,
    `${h}/AppData/Roaming/VSCodium*/User/**`,
  ];
}

export interface ApprovalDeps {
  clock: Clock;
  logger: Logger;
  transcript: Transcript;
  paths: PathContext;
  /** Workspace folders, for "inside the workspace". The session's cwd counts only when it is inside one of them. */
  workspaceFolders(): readonly string[];
  /** Folders that count as inside the workspace for reads only (Pi's skills, prompts, themes and docs). */
  readRoots?(): readonly string[];
  /** Always-confirm globs (`hostProtectedGlobs`). */
  protectedGlobs: readonly string[];
  /**
   * Resolves symbolic links (the real path of an absolute path, or of its nearest existing parent plus the rest).
   * Decisions about paths use the real path (core.md §5); without it only the text of a path is judged.
   */
  realPath?(absolute: string): string | undefined;
  /**
   * Reads folders for decisions that depend on what is on disk (`PathContext.fs`): globs in shell lines, recursive
   * searches that may reach a secret, the name Pi's `read` opens. Without it those calls ask.
   */
  fs?: FsView;
  apply(deltas: { t: "set"; key: "approvals"; value: ApprovalVM[] }[]): void;
  mode(): PermissionMode;
  workspaceTrusted(): boolean;
  /** Switches of the policy, read on every decision (`piAtelier.approval.autoAllowReadOnlyShell`, …). */
  flags?(): ApprovalFlags;
  /** Session, workspace and user rules. */
  rules: RuleStore;
  /** Allow rules that settings stand for (`piAtelier.web.allowedDomains`). Not stored, not removable here. */
  settingRules?(): ApprovalRule[];
  /** Tool annotations announced by the bridge's hello / tools event. */
  toolHints(name: string): ToolHints | undefined;
  /** Authoritative MCP server / tool split, when the bridge's tool list has it. */
  mcpOf(name: string): { server: string; tool: string } | undefined;
  seenUrlKeys(): ReadonlySet<string>;
  /** Resources `list_mcp_resources` returned in this session (`mcpResourceKey`). */
  listedMcpResources?(): ReadonlySet<string>;
  /** Number of approvals waiting changed. */
  onWaitingChanged(count: number): void;
  /** A new approval is waiting for the user. */
  onAsk(vm: ApprovalVM): void;
  /** "Deny and stop": end the run after answering. */
  stopRun(): void;
  newId(): string;
  /**
   * Called before a call is allowed (by the user or the policy). When it returns a promise, the `allow` reply waits
   * for it: the checkpoint of the file the call changes is saved first (core.md §7.1).
   */
  beforeAllow?(gate: PendingGate): Promise<void> | undefined;
  /** The policy allowed a shell call because it only reads: the checkpoint need not count it as a change. */
  readOnlyShell?(toolCallId: ToolCallId): void;
  /** True when the VS Code layer can show a proposal in an editable diff editor (`ApprovalVM.canEdit`). */
  editableProposals?(): boolean;
}

interface Pending {
  vm: ApprovalVM;
  gate: PendingGate;
  request: ApprovalRequest;
  suggestions: Map<string, RuleSuggestion>;
  unsubscribe: Unsubscribe;
}

export type ResolveResult = { ok: true } | { ok: false; error: ReplyError };

export class Approvals {
  private readonly pending = new Map<ApprovalId, Pending>();
  private readonly idByTool = new Map<ToolCallId, ApprovalId>();
  private readonly gatedCalls = new Set<ToolCallId>();
  private counter = 0;
  /** `web_fetch` calls of seen URLs allowed without asking in this run. */
  private seenFetches = 0;
  /**
   * Allowed calls that may change what is on disk (`mayChangeDisk`) and have not finished: while one is here, nothing is
   * allowed on the strength of the disk (`ApprovalFlags.diskUnsettled`, core.md §5.4).
   */
  private readonly unsettled = new Set<ToolCallId>();

  constructor(private readonly deps: ApprovalDeps) {}

  get count(): number {
    return this.pending.size;
  }

  /** True when a gate for this call reached the host (used to detect calls that bypassed the bridge). */
  wasGated(toolCallId: ToolCallId): boolean {
    return this.gatedCalls.has(toolCallId);
  }

  rules(): ApprovalRule[] {
    return [...this.deps.rules.all(), ...(this.deps.settingRules?.() ?? [])];
  }

  // ---------------------------------------------------------------------------------------------
  // Gates
  // ---------------------------------------------------------------------------------------------

  onGate(gate: PendingGate): void {
    const g = gate.request;
    this.gatedCalls.add(g.toolCallId);
    const request = this.buildRequest(g.toolCallId, g.parentToolCallId, g.tool, g.input, g.hints);
    const diff = this.previewDiff(gate);
    if (diff) this.deps.transcript.setFinalPreview(g.toolCallId, { t: "diff", diff, final: true }, diffMeta(diff));

    const decision = this.decideNow(request);
    if (decision.action !== "ask") {
      // A re-issued gate for a call that was waiting replaces the old card.
      const previous = this.idByTool.get(g.toolCallId);
      if (previous !== undefined) this.remove(previous);
      this.answer(gate, request, decision, false);
      return;
    }

    const previousId = this.idByTool.get(g.toolCallId);
    const previous = previousId === undefined ? undefined : this.pending.get(previousId);
    if (previous) {
      previous.unsubscribe();
      this.pending.delete(previous.vm.id);
    }
    const id = previous?.vm.id ?? `ap${++this.counter}`;
    const suggestions = new Map<string, RuleSuggestion>();
    const vm = this.buildVM(id, gate, request, decision, diff, suggestions);
    const entry: Pending = { vm, gate, request, suggestions, unsubscribe: () => {} };
    entry.unsubscribe = gate.onGone(() => this.gone(id, gate));
    this.pending.set(id, entry);
    this.idByTool.set(g.toolCallId, id);
    this.deps.transcript.patchTool(g.toolCallId, { phase: "approval", approvalId: id });
    this.publish();
    if (!previous) {
      this.log(request, `${id} waiting for the user (${decision.code})`);
      this.deps.onAsk(vm);
    }
  }

  private buildRequest(
    toolCallId: ToolCallId,
    parentToolCallId: ToolCallId | undefined,
    tool: string,
    input: unknown,
    hints: ToolHints | undefined,
  ): ApprovalRequest {
    const annotations = toAnnotations(hints ?? this.deps.toolHints(tool));
    const mcp = this.deps.mcpOf(tool);
    return createApprovalRequest(
      { toolCallId, ...(parentToolCallId !== undefined ? { parentToolCallId } : {}), toolName: tool, input },
      {
        ...this.pathContext(),
        seenUrlKeys: this.deps.seenUrlKeys(),
        ...(this.deps.listedMcpResources ? { listedMcpResources: this.deps.listedMcpResources() } : {}),
        ...(annotations ? { annotations } : {}),
        ...(mcp ? { mcp } : {}),
      },
    );
  }

  /** Where paths are judged: the session's folders, real paths and disk. */
  private pathContext(): PolicyPathContext {
    return {
      cwd: this.deps.paths.cwd,
      home: this.deps.paths.home,
      workspaceFolders: this.deps.workspaceFolders(),
      readRoots: this.deps.readRoots?.() ?? [],
      protectedGlobs: this.deps.protectedGlobs,
      ...(this.deps.realPath ? { realPath: (p: string) => this.deps.realPath?.(p) } : {}),
      ...(this.deps.fs ? { fs: this.deps.fs } : {}),
    };
  }

  /** An allowed call that may change the disk holds back allowing on it until the call finishes. */
  private noteAllowed(request: ApprovalRequest): void {
    if (mayChangeDisk(request.toolName, request.input, this.pathContext())) this.unsettled.add(request.toolCallId);
  }

  private decideNow(request: ApprovalRequest): Decision {
    const flags = {
      ...(this.deps.flags?.() ?? {}),
      seenUrlFetchBudget: SEEN_URL_FETCHES_PER_RUN - this.seenFetches,
      diskUnsettled: this.unsettled.size > 0,
    };
    return decide(request, {
      mode: this.deps.mode(),
      rules: this.rules(),
      workspaceTrusted: this.deps.workspaceTrusted(),
      flags,
    });
  }

  /** A new run: the budget of pages opened without asking starts again (audit A-14). */
  beginRun(): void {
    this.seenFetches = 0;
    this.unsettled.clear();
  }

  private previewDiff(gate: PendingGate): DiffVM | undefined {
    const preview = gate.request.preview;
    if (!preview) return undefined;
    const target = fileRef(preview.path, this.deps.paths);
    const isNew = preview.before === null || preview.beforeHash === "absent";
    if (preview.omitted) return opaqueDiff(target, isNew, preview.omitted);
    if (preview.after === undefined) return undefined;
    return diffContents(target, preview.before ?? null, preview.after);
  }

  /** Answers a gate the user did not need to see (or whose decision changed while it waited: `reevaluated`). */
  private answer(gate: PendingGate, request: ApprovalRequest, decision: Decision, reevaluated: boolean): void {
    const toolCallId = gate.request.toolCallId;
    const rules = decision.rules ?? (decision.rule ? [decision.rule] : []);
    const by =
      rules.length > 0 ? rules.map((rule) => `${rule.scope} rule ${ruleText(rule.match)}`).join(", ") : "policy";
    const verb = decision.action === "allow" ? "allowed" : "denied";
    const when = reevaluated ? " after a mode, trust or rule change" : "";
    this.log(request, `${verb} by ${by}${when} (${decision.code})`);
    if (decision.action === "allow") {
      this.noteAllowed(request);
      if (decision.code === "urlSeen") this.seenFetches += 1;
      if (decision.code === "readOnlyShell" || decision.code === "planReadOnlyShell") {
        this.deps.readOnlyShell?.(toolCallId);
      }
      this.sendAllow(gate);
      const call = this.deps.transcript.getTool(toolCallId)?.call;
      if (call?.phase === "approval") {
        this.deps.transcript.patchTool(toolCallId, { phase: "running", t0: this.deps.clock.now() }, ["approvalId"]);
      }
      return;
    }
    const reason = decision.modelReason ?? userRejectedReason(request);
    gate.reply({ t: "gateReply", d: "deny", reason });
    const denied: DeniedVM = { by: deniedBy(decision.code), reason };
    this.deps.transcript.patchTool(toolCallId, { phase: "denied", denied }, ["approvalId"]);
  }

  private gone(id: ApprovalId, gate: PendingGate): void {
    const entry = this.pending.get(id);
    if (!entry || entry.gate !== gate) return;
    this.remove(id);
    this.log(entry.request, `${id} withdrawn before the user answered`);
    const call = this.deps.transcript.getTool(gate.request.toolCallId)?.call;
    if (call?.phase === "approval") this.deps.transcript.patchTool(call.id, { phase: "aborted" }, ["approvalId"]);
    this.publish();
  }

  private remove(id: ApprovalId): Pending | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    entry.unsubscribe();
    this.pending.delete(id);
    if (this.idByTool.get(entry.vm.toolCallId) === id) this.idByTool.delete(entry.vm.toolCallId);
    return entry;
  }

  private publish(): void {
    this.deps.apply([{ t: "set", key: "approvals", value: [...this.pending.values()].map((p) => p.vm) }]);
    this.deps.onWaitingChanged(this.pending.size);
  }

  /** Answers `allow`, after `beforeAllow` (the checkpoint) when there is one. */
  private sendAllow(gate: PendingGate, content?: string): void {
    const reply = allowReply(gate, content);
    let before: Promise<void> | undefined;
    try {
      before = this.deps.beforeAllow?.(gate);
    } catch (error) {
      this.deps.logger.error("preparing an allowed call failed", error);
    }
    if (!before) {
      gate.reply(reply);
      return;
    }
    void before
      .catch((error: unknown) => this.deps.logger.error("preparing an allowed call failed", error))
      .then(() => gate.reply(reply));
  }

  // ---------------------------------------------------------------------------------------------
  // The user's answer
  // ---------------------------------------------------------------------------------------------

  resolve(
    id: ApprovalId,
    decision: ApprovalDecision,
    /** `content`: the user's own version of the proposal (native diff editor); applies to `id` only. */
    options: {
      ruleId?: string;
      feedback?: string;
      similar?: boolean;
      similarIds?: readonly ApprovalId[];
      content?: string;
    },
  ): ResolveResult {
    const entry = this.pending.get(id);
    if (!entry) return { ok: false, error: { code: "notFound", message: `approval ${id} is not pending` } };
    if (!entry.gate.pending) {
      this.remove(id);
      this.publish();
      return { ok: false, error: { code: "expired", message: `approval ${id} was already resolved` } };
    }
    if (entry.vm.stale && (decision === "allow" || decision === "allowRule")) {
      return { ok: false, error: { code: "refused", message: "the proposal is being recomputed" } };
    }
    const targets = [entry];
    if (options.similar) {
      // Only approvals the user saw in the dock (their ids come with the intent), never ones that arrived later.
      const seen = new Set(options.similarIds ?? []);
      for (const p of this.pending.values()) {
        if (p !== entry && seen.has(p.vm.id) && p.vm.kind === entry.vm.kind && p.gate.pending) targets.push(p);
      }
    }

    let suggestion: RuleSuggestion | undefined;
    if (decision === "allowRule") {
      suggestion = options.ruleId === undefined ? undefined : entry.suggestions.get(options.ruleId);
      if (!suggestion) return { ok: false, error: { code: "invalid", message: `unknown rule ${options.ruleId}` } };
      // Session scope: stored synchronously, so the re-evaluation below already sees it.
      void this.deps.rules.add(
        toRule(suggestion.match, { id: this.deps.newId(), scope: "session", createdAt: this.deps.clock.now() }),
      );
    }

    const now = this.deps.clock.now();
    for (const target of targets) {
      this.remove(target.vm.id);
      const toolCallId = target.vm.toolCallId;
      const after = ` after ${seconds(now - target.vm.ts)}`;
      const same = target === entry ? "" : ` (same answer as ${entry.vm.id})`;
      if (decision === "allow" || decision === "allowRule") {
        const content = target === entry ? options.content : undefined;
        const rule = suggestion && target === entry ? ` and added a session rule ${ruleText(suggestion.match)}` : "";
        const edited = content !== undefined ? " (with the user's edit)" : "";
        this.log(target.request, `${target.vm.id} allowed by the user${rule}${edited}${same}${after}`);
        this.noteAllowed(target.request);
        this.sendAllow(target.gate, content);
        this.deps.transcript.patchTool(
          toolCallId,
          { phase: "running", t0: this.deps.clock.now(), ...(content !== undefined ? { userEdited: true } : {}) },
          ["approvalId"],
        );
      } else {
        const feedback = options.feedback?.trim();
        const how = decision === "denyAndStop" ? "denied by the user and the run stopped" : "denied by the user";
        this.log(target.request, `${target.vm.id} ${how}${feedback ? " (with feedback)" : ""}${same}${after}`);
        const reason = userRejectedReason(target.request, feedback);
        target.gate.reply({
          t: "gateReply",
          d: "deny",
          reason,
          ...(decision === "denyAndStop" ? { terminate: true } : {}),
        });
        const denied: DeniedVM = { by: "user", reason };
        if (feedback) denied.feedback = feedback;
        this.deps.transcript.patchTool(toolCallId, { phase: "denied", denied }, ["approvalId"]);
      }
    }
    // A new rule may cover other waiting calls.
    if (decision === "allowRule") this.reevaluate(false);
    this.publish();
    if (decision === "denyAndStop") this.deps.stopRun();
    return { ok: true };
  }

  /** Mode, trust or rules changed: answer what the policy now decides on its own. */
  reevaluate(publish = true): void {
    let changed = false;
    for (const entry of [...this.pending.values()]) {
      if (!entry.gate.pending) continue;
      const decision = this.decideNow(entry.request);
      if (decision.action === "ask") continue;
      this.remove(entry.vm.id);
      this.answer(entry.gate, entry.request, decision, true);
      changed = true;
    }
    if (changed && publish) this.publish();
  }

  /**
   * A call finished (every `tool_execution_end`): it no longer holds back allowing on the disk, and its children (a
   * codemode script's calls) can no longer run, so their requests are dropped.
   */
  dropChildrenOf(parentId: ToolCallId): void {
    this.unsettled.delete(parentId);
    let changed = false;
    for (const entry of [...this.pending.values()]) {
      if (entry.request.parentToolCallId !== parentId) continue;
      this.remove(entry.vm.id);
      this.log(entry.request, `${entry.vm.id} denied because its parent call ended`);
      entry.gate.reply({ t: "gateReply", d: "deny", reason: userRejectedReason(entry.request) });
      this.deps.transcript.patchTool(entry.vm.toolCallId, { phase: "aborted" }, ["approvalId"]);
      changed = true;
    }
    if (changed) this.publish();
  }

  /** The run stops or the process went away: forget every waiting request (the bridge denies them). */
  clear(): void {
    this.unsettled.clear();
    if (this.pending.size === 0) return;
    for (const entry of [...this.pending.values()]) {
      this.remove(entry.vm.id);
      this.log(entry.request, `${entry.vm.id} dropped: the run stopped before the user answered`);
      const call = this.deps.transcript.getTool(entry.vm.toolCallId)?.call;
      if (call?.phase === "approval") this.deps.transcript.patchTool(call.id, { phase: "aborted" }, ["approvalId"]);
    }
    this.publish();
  }

  /** Forgets session rules (a new process for another session). */
  resetSession(): void {
    this.deps.rules.clearSession();
    this.gatedCalls.clear();
  }

  pendingVM(id: ApprovalId): ApprovalVM | undefined {
    return this.pending.get(id)?.vm;
  }

  /** The gate behind a pending approval (its exact preview, for the native diff editor). */
  pendingGate(id: ApprovalId): PendingGate | undefined {
    const gate = this.pending.get(id)?.gate;
    return gate?.pending ? gate : undefined;
  }

  // ---------------------------------------------------------------------------------------------
  // Log
  // ---------------------------------------------------------------------------------------------

  /**
   * A call the bridge let through on its own because of Auto mode (core.md §5.6: `nonWrites` or `all`). It never
   * reaches `onGate`, so this is its only line in the log. The request is built from the text alone (no file system,
   * no symbolic links): it is only described here, never judged.
   */
  logBridgeAllowed(toolCallId: ToolCallId, toolName: string, input: unknown, autoAllow: string): void {
    const mcp = this.deps.mcpOf(toolName);
    const request = createApprovalRequest(
      { toolCallId, toolName, input },
      {
        cwd: this.deps.paths.cwd,
        home: this.deps.paths.home,
        workspaceFolders: this.deps.workspaceFolders(),
        readRoots: [],
        protectedGlobs: this.deps.protectedGlobs,
        ...(mcp ? { mcp } : {}),
      },
    );
    this.log(request, `allowed by the bridge in Auto mode (${autoAllow})`);
  }

  /** `approval: <what>: <the call>`, one line in the log. */
  private log(request: ApprovalRequest, what: string): void {
    this.deps.logger.info(`approval: ${what}: ${this.logSubject(request)}`);
  }

  /** The call as the log shows it: the shell line, the file, the page without its query, or the tool's name. */
  private logSubject(request: ApprovalRequest): string {
    const kind = approvalKind(request);
    const tool = logText(request.toolName);
    switch (kind) {
      case "bash":
        return `${tool} "${logText(request.command ?? "")}"`;
      case "webFetch":
        return request.url ? `${tool} ${logUrl(request.url.href)}` : tool;
      default: {
        const title = this.title(request, kind);
        return title === request.toolName ? tool : `${tool} ${logText(title)}`;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // View model
  // ---------------------------------------------------------------------------------------------

  private buildVM(
    id: ApprovalId,
    gate: PendingGate,
    request: ApprovalRequest,
    decision: Decision,
    diff: DiffVM | undefined,
    suggestions: Map<string, RuleSuggestion>,
  ): ApprovalVM {
    const g = gate.request;
    const kind = approvalKind(request);
    const tool = this.deps.transcript.getTool(g.toolCallId);
    const vm: ApprovalVM = {
      id,
      toolCallId: g.toolCallId,
      kind,
      toolName: g.tool,
      title: this.title(request, kind),
      reasons: reasonsFor(decision.code, request, g.hints ?? this.deps.toolHints(g.tool)),
      suggestedRules: [],
      // The proposal can be edited in the native diff editor when its full text is known (core.md §6.4).
      canEdit:
        (this.deps.editableProposals?.() ?? false) &&
        (kind === "edit" || kind === "write") &&
        g.preview !== undefined &&
        g.preview.omitted === undefined &&
        g.preview.after !== undefined &&
        (kind === "write" || typeof g.preview.before === "string"),
      rev: g.rev,
      ts: this.deps.clock.now(),
    };
    if (tool) vm.rowId = tool.rowId;
    if (diff) {
      vm.diff = diff;
      vm.summary = diffSummary(diff);
    }
    if (kind === "bash" && request.command !== undefined) {
      vm.command = request.command;
      vm.cwd = this.deps.paths.cwd;
    }
    if (kind === "webFetch" && request.url) vm.url = request.url.href;
    if (request.textPath !== undefined && request.path !== undefined) vm.realPath = request.path.absolute;
    if (kind === "mcp" && request.mcp) vm.server = request.mcp.server;
    if (kind === "mcp" || kind === "tool") {
      const text = safeJson(g.input, 2);
      vm.argsText = text.length > DOCK_ARGS_MAX_CHARS ? `${text.slice(0, DOCK_ARGS_MAX_CHARS)}…` : text;
    }
    if (g.parentToolCallId !== undefined) {
      const parent = this.deps.transcript.getTool(g.parentToolCallId)?.call;
      vm.parent = { toolCallId: g.parentToolCallId, toolName: parent?.name ?? "", title: parent?.title ?? "" };
    } else {
      const batch = this.deps.transcript.batchPosition(g.toolCallId);
      if (batch) vm.batch = batch;
    }
    const offered = suggestRules(request, { mode: this.deps.mode(), workspaceTrusted: this.deps.workspaceTrusted() });
    offered.forEach((suggestion, index) => {
      const ruleId = `${id}.r${index + 1}`;
      suggestions.set(ruleId, suggestion);
      vm.suggestedRules.push(suggestedRuleVM(ruleId, suggestion.match, request));
    });
    return vm;
  }

  private title(request: ApprovalRequest, kind: ApprovalKind): string {
    switch (kind) {
      case "edit":
      case "write": {
        const raw = (request.input as { path?: unknown } | null)?.path;
        return typeof raw === "string" ? fileRef(raw, this.deps.paths).path : request.toolName;
      }
      case "bash":
        return oneLine(request.command ?? request.toolName);
      case "webFetch":
        return request.url?.href ?? request.toolName;
      case "mcp":
        return request.mcp ? `${request.mcp.server} › ${request.mcp.tool}` : request.toolName;
      default: {
        // `read` / `grep` / `find` / `ls` outside the workspace: the path is what the user decides on.
        const raw = READ_PATH_TOOLS.has(request.toolName) ? readToolPath(request.toolName, request.input) : undefined;
        return raw === undefined ? request.toolName : fileRef(raw, this.deps.paths).path;
      }
    }
  }
}

function allowReply(
  gate: PendingGate,
  content?: string,
): { t: "gateReply"; d: "allow"; expect?: string; content?: string } {
  const expect = gate.request.preview?.beforeHash;
  return {
    t: "gateReply",
    d: "allow",
    ...(expect !== undefined ? { expect } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

function deniedBy(code: DecisionCode): DeniedVM["by"] {
  return code === "planMode" ? "plan" : "policy";
}

/** `6.0 s` */
function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

/** A rule as the log shows it: `prefix "npm test"`, `glob src/**`, `domain docs.example.com/guide/`, … */
function ruleText(match: RuleMatcher): string {
  switch (match.kind) {
    case "tool":
      return `tool ${logText(match.toolName)}`;
    case "bashExact":
      return `exact "${logText(match.command)}"`;
    case "bashPrefix":
      return `prefix "${logText(match.prefix)}"`;
    case "path":
      return `${match.tools !== undefined && match.tools.length > 0 ? `${match.tools.join("/")} ` : ""}glob ${logText(match.glob)}`;
    case "mcpServer":
      return `MCP server ${logText(match.server)}`;
    case "mcpTool":
      return `MCP tool ${logText(`${match.server} › ${match.tool}`)}`;
    case "webDomain":
      return `${match.exactHost ? "host" : "domain"} ${logText(`${match.domain}${match.pathPrefix ?? ""}`)}`;
  }
}

export function approvalKind(request: ApprovalRequest): ApprovalKind {
  switch (request.toolClass) {
    case "edit":
      return request.toolName === "write" ? "write" : "edit";
    case "shell":
      return "bash";
    case "webFetch":
      return "webFetch";
    case "mcpOther":
    case "mcpReadOnly":
      return "mcp";
    default:
      return "tool";
  }
}

/** A recursive search in the request reaches a secret, or more than can be checked (audit A-7). */
function searchReaches(request: ApprovalRequest): boolean {
  if (request.path?.searchReach !== undefined) return true;
  return request.shellReads?.some((read) => read.path.searchReach !== undefined) === true;
}

function reasonsFor(code: DecisionCode, request: ApprovalRequest, hints: ToolHints | undefined): ApprovalReason[] {
  const reasons: ApprovalReason[] = [];
  const shell =
    request.toolClass === "shell" && request.command !== undefined ? splitBashCommand(request.command) : undefined;
  switch (code) {
    case "outsideWorkspace":
      reasons.push("outsideWorkspace");
      break;
    case "protectedPath":
      reasons.push("protectedPath");
      if (searchReaches(request)) reasons.push("searchReach");
      break;
    case "complexCommand":
      reasons.push("mode");
      break;
    case "urlUnseen":
      reasons.push("modelBuiltUrl");
      break;
    case "fetchLimit":
      reasons.push("fetchLimit");
      break;
    case "privateAddress":
      reasons.push("privateAddress");
      break;
    case "untrustedWorkspace":
      reasons.push("untrustedWorkspace");
      break;
    case "linkedPath":
      break;
    case "batchChange":
      reasons.push("batchChange");
      break;
    default:
      reasons.push("mode");
  }
  // Invisible characters first: the user must look at the revealed command before anything else (audit A-1, C-1).
  if (shell?.hiddenCharacters) reasons.push("hiddenCharacters");
  if (code === "complexCommand" && shell !== undefined) {
    const { hasSubstitution, hasRedirection, hasBackground, hasGrouping, unbalanced } = shell;
    if (hasSubstitution || hasRedirection || hasBackground || hasGrouping || unbalanced) reasons.push("shellSyntax");
  } else if (code === "complexCommand") {
    reasons.push("shellSyntax");
  }
  if (request.textPath !== undefined) reasons.push("linkedPath");
  if (request.toolClass === "unknown") reasons.push("unknownTool");
  if (hints?.destructive === true) reasons.push("destructiveHint");
  return reasons;
}

function suggestedRuleVM(id: string, match: RuleMatcher, request: ApprovalRequest): SuggestedRuleVM {
  switch (match.kind) {
    case "path":
      return {
        id,
        scope: "session",
        tool: match.tools !== undefined && match.tools.length > 0 ? match.tools.join(", ") : request.toolName,
        pattern: match.glob,
        match: "glob",
      };
    case "bashExact":
      return { id, scope: "session", tool: request.toolName, pattern: match.command, match: "exact" };
    case "bashPrefix":
      return { id, scope: "session", tool: request.toolName, pattern: match.prefix, match: "prefix" };
    case "mcpTool":
      return { id, scope: "session", tool: request.toolName, match: "any" };
    case "mcpServer":
      return { id, scope: "session", tool: `mcp__${match.server}__*`, match: "any" };
    case "webDomain":
      return match.pathPrefix !== undefined
        ? {
            id,
            scope: "session",
            tool: request.toolName,
            pattern: `${match.domain}${match.pathPrefix}`,
            match: "prefix",
          }
        : { id, scope: "session", tool: request.toolName, pattern: match.domain, match: "host" };
    case "tool":
      return { id, scope: "session", tool: match.toolName, match: "any" };
  }
}

function toAnnotations(hints: ToolHints | undefined): ToolAnnotations | undefined {
  if (!hints) return undefined;
  const out: ToolAnnotations = {};
  if (hints.readOnly !== undefined) out.readOnlyHint = hints.readOnly;
  if (hints.destructive !== undefined) out.destructiveHint = hints.destructive;
  if (hints.idempotent !== undefined) out.idempotentHint = hints.idempotent;
  if (hints.openWorld !== undefined) out.openWorldHint = hints.openWorld;
  return out;
}
