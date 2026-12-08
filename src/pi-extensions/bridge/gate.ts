// The approval gate: Pi's `tool_call` hook (docs/design/core.md 4.8).
//
// For every call `autoAllow` does not cover, the bridge sends a `gate` dialog to the host and applies the
// answer. It fails closed: an exception, a missing token, no UI, a cancelled or aborted dialog, a malformed
// reply or the wrong token all block the call. There is no timeout; `ctx.signal` lets `abort` end the wait.

import { mayChangeDisk } from "@shared/approval";
import {
  type BridgeEventBody,
  encodeGate,
  type GateFilePreview,
  type GateRequest,
  parseGateReply,
} from "@shared/protocol/bridge";
import { createTwoFilesPatch } from "diff";
import { autoAllows, isBuiltin, readScope, type ToolInfoLike, toolHints } from "./policy";
import {
  buildFilePreview,
  type DryRunResult,
  editableText,
  type FileTool,
  hashOf,
  isBinary,
  type PreviewEngine,
} from "./preview";
import type { BridgeState } from "./state";

// Model-facing reasons for blocks the bridge decides itself. English, short, fixed.
export const REASON = {
  noToken: "Tool call blocked: the approval bridge is not configured.",
  noUi: "Tool call blocked: no approval UI is available.",
  noApproval: "Tool call blocked: no valid approval was received.",
  aborted: "Tool call blocked: the run was aborted while waiting for approval.",
  unverifiable: "Tool call blocked: the approval could not be verified against the file.",
  fileChanging: "Tool call blocked: the file kept changing while waiting for approval.",
  invalidReply: "Tool call blocked: the approval reply was not valid for this tool.",
  denied: "The user rejected this tool call.",
  tooManyRounds: "Tool call blocked: approval was not reached.",
} as const;

/** Re-issued gates after a failed `expect` before the bridge gives up (core.md 4.8 step 4). */
export const MAX_EXPECT_MISMATCHES = 5;
/** Hard cap on rounds of one gate (recompute requests included), against a host stuck in a loop. */
export const MAX_ROUNDS = 100;
/** Cap of the patch appended to the result when the user edited the proposal (core.md 6.4). */
export const NOTE_PATCH_BYTES = 2048;

export interface ToolCallEventLike {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
}

export interface ToolResultEventLike {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  content: unknown[];
  structuredContent?: unknown;
}

export interface GateContextLike {
  /** The session's working directory: reads that stay below it (or below the configured roots) need no gate. */
  readonly cwd?: string;
  readonly hasUI: boolean;
  readonly signal: AbortSignal | undefined;
  readonly ui: {
    input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  };
}

export interface BlockResult {
  block: true;
  reason: string;
  terminate?: true;
}

export interface GateDeps {
  state: BridgeState;
  /** Dry-run engine for this session; undefined when Pi cannot dry-run its tools. */
  preview(): PreviewEngine | undefined;
  toolInfo(name: string): ToolInfoLike | undefined;
  emitEvent(event: BridgeEventBody): void;
  log(level: "info" | "warning" | "error", message: string): void;
}

interface Approval {
  /** Stable JSON of the arguments as approved, to detect later changes by other extensions. */
  input: string;
  /** Appended to the tool result when the user edited the proposal. */
  note?: string;
}

const block = (reason: string): BlockResult => ({ block: true, reason });

/** JSON with sorted object keys, so equal values always compare equal. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) sorted[k] = (v as Record<string, unknown>)[k];
      return sorted;
    }
    return v;
  });
}

/** Cuts a patch at a line boundary so it fits in `maxBytes` UTF-8 bytes. */
export function capPatch(patch: string, maxBytes: number): string {
  if (Buffer.byteLength(patch, "utf8") <= maxBytes) return patch;
  const marker = "\n… (patch truncated)";
  const budget = maxBytes - Buffer.byteLength(marker, "utf8");
  let out = "";
  let used = 0;
  for (const line of patch.split("\n")) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (used + size > budget) break;
    out += `${line}\n`;
    used += size;
  }
  return `${out.replace(/\n$/, "")}${marker}`;
}

/** The visible note appended to the result of a call whose proposal the user edited (core.md 6.4). */
export function userEditNote(displayPath: string, proposed: string, approved: string): string {
  const patch = createTwoFilesPatch(displayPath, displayPath, proposed, approved, "proposed", "approved", {
    context: 2,
  });
  const body = patch.split("\n").slice(2).join("\n").trim();
  return (
    "Note: the user edited your proposed change before approving it, and the file was written with the " +
    `user's version. What the user changed relative to your proposal:\n${capPatch(body, NOTE_PATCH_BYTES)}`
  );
}

export class Gatekeeper {
  private readonly approvals = new Map<string, Approval>();
  /**
   * Allowed calls that may change what is on disk (`mayChangeDisk`) and have not finished. Pi judges every call of an
   * assistant message before it runs any, so while one is here no read is allowed on what the disk shows now
   * (docs/design/core.md 5.4).
   */
  private readonly unsettled = new Set<string>();

  constructor(private readonly deps: GateDeps) {}

  /** `tool_call` handler. Never throws: any failure blocks the call. */
  async onToolCall(event: ToolCallEventLike, ctx: GateContextLike): Promise<BlockResult | undefined> {
    try {
      return await this.gate(event, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log("error", `gate for ${event.toolName} failed: ${message}`);
      return block(`Tool call blocked: the approval bridge failed (${message}).`);
    }
  }

  /** `tool_result` handler: reports input changed after approval, appends the user-edit note. */
  onToolResult(event: ToolResultEventLike): { content: unknown[]; structuredContent?: unknown } | undefined {
    const approval = this.approvals.get(event.toolCallId);
    if (!approval) return undefined;
    this.approvals.delete(event.toolCallId);
    if (stableJson(event.input) !== approval.input) {
      this.deps.emitEvent({ name: "inputChanged", toolCallId: event.toolCallId, tool: event.toolName });
    }
    if (approval.note === undefined) return undefined;
    return {
      content: [...event.content, { type: "text", text: approval.note }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  }

  /** The call finished or was blocked by someone else: forget it. */
  onToolExecutionEnd(toolCallId: string): void {
    this.approvals.delete(toolCallId);
    this.unsettled.delete(toolCallId);
    this.deps.preview()?.forget(toolCallId);
  }

  /** A new turn: every call of the previous assistant message has finished. */
  onTurnStart(): void {
    this.unsettled.clear();
  }

  /** End of a batch or a session change. */
  clear(): void {
    this.approvals.clear();
    this.unsettled.clear();
    this.deps.preview()?.clear();
  }

  get pendingApprovals(): number {
    return this.approvals.size;
  }

  // -- the gate ---------------------------------------------------------------------------------------

  private async gate(event: ToolCallEventLike, ctx: GateContextLike): Promise<BlockResult | undefined> {
    const { state } = this.deps;
    const tool = event.toolName;
    const info = this.deps.toolInfo(tool);
    const scope = readScope(state.config, ctx.cwd);
    if (autoAllows(state.config.autoAllow, tool, info, event.input, scope, this.unsettled.size === 0)) {
      this.noteAllowed(event, scope);
      return undefined;
    }

    const token = state.token;
    if (token === undefined) return block(REASON.noToken);
    if (!ctx.hasUI) return block(REASON.noUi);

    // Previews only for Pi's own edit/write: another extension may have replaced them (remote editing, …),
    // in which case the host shows the raw arguments.
    const fileTool: FileTool | undefined = (tool === "edit" || tool === "write") && isBuiltin(info) ? tool : undefined;
    const engine = fileTool ? this.deps.preview() : undefined;
    const hints = toolHints(info);

    let rev = 0;
    let mismatches = 0;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let dry: DryRunResult | undefined;
      let preview: GateFilePreview | undefined;
      if (engine && fileTool) {
        const result = await engine.dryRun(fileTool, event.input);
        // The call cannot apply: the model gets Pi's own error, and the user is not asked.
        if (!result.ok) return block(result.error);
        dry = result;
        preview = buildFilePreview(result.path, result.before, result.after, state.config.previewMaxBytes);
      }

      const body: Omit<GateRequest, "v" | "k"> = {
        t: "gate",
        toolCallId: event.toolCallId,
        ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
        tool,
        input: event.input,
        rev,
        ...(hints ? { hints } : {}),
        ...(preview ? { preview } : {}),
      };
      const { title, placeholder } = encodeGate(body, token);

      const signal = ctx.signal;
      if (signal?.aborted) return block(REASON.aborted);
      const answer = await ctx.ui.input(title, placeholder, signal ? { signal } : {});
      if (signal?.aborted) return block(REASON.aborted);

      const parsed = parseGateReply(answer, token);
      if (!parsed.ok) {
        if (answer !== undefined) {
          this.deps.log(
            "warning",
            `rejected gate reply for ${tool}: ${parsed.error}${parsed.detail ? ` (${parsed.detail})` : ""}`,
          );
        }
        return block(REASON.noApproval);
      }
      const reply = parsed.value;

      if (reply.d === "deny") {
        return {
          block: true,
          reason: reply.reason.trim() || REASON.denied,
          ...(reply.terminate ? { terminate: true } : {}),
        };
      }
      if (reply.d === "recompute") {
        rev++;
        continue;
      }

      // allow
      if (reply.expect !== undefined) {
        if (!dry || !engine) return block(REASON.unverifiable);
        const now = hashOf(await engine.currentContent(dry.path));
        if (now !== reply.expect) {
          mismatches++;
          if (mismatches >= MAX_EXPECT_MISMATCHES) return block(REASON.fileChanging);
          rev++;
          continue;
        }
      }

      let note: string | undefined;
      if (reply.content !== undefined) {
        if (!fileTool || !engine || !dry) return block(REASON.invalidReply);
        const applied = await this.applyUserContent(fileTool, event.input, reply.content, dry, engine);
        if (!applied.ok) return block(applied.reason);
        note = userEditNote(String(event.input.path ?? dry.path), dry.after, applied.dry.after);
        dry = applied.dry;
      }

      this.approvals.set(event.toolCallId, { input: stableJson(event.input), ...(note !== undefined ? { note } : {}) });
      if (engine && fileTool && dry) engine.remember(event.toolCallId, fileTool, dry.path, event.input);
      this.noteAllowed(event, scope);
      return undefined;
    }
    return block(REASON.tooManyRounds);
  }

  /** An allowed call that may change the disk holds back reads on it until it finishes. */
  private noteAllowed(event: ToolCallEventLike, scope: ReturnType<typeof readScope>): void {
    if (mayChangeDisk(event.toolName, event.input, scope)) this.unsettled.add(event.toolCallId);
  }

  /**
   * The user changed the proposal (core.md 6.4): rewrite the arguments in place so Pi writes the user's
   * version. `write` takes the content as is; `edit` becomes one replacement of the whole current text.
   * The rewritten call is dry-run again, so what is recorded is exactly what Pi will write.
   */
  private async applyUserContent(
    tool: FileTool,
    input: Record<string, unknown>,
    content: string,
    dry: DryRunResult,
    engine: PreviewEngine,
  ): Promise<{ ok: true; dry: DryRunResult } | { ok: false; reason: string }> {
    if (tool === "write") {
      input.content = content;
    } else {
      if (dry.before === null || isBinary(dry.before)) return { ok: false, reason: REASON.invalidReply };
      input.edits = [{ oldText: editableText(dry.before), newText: content }];
    }
    const again = await engine.dryRun(tool, input);
    if (!again.ok)
      return { ok: false, reason: `Tool call blocked: the user's version could not be applied (${again.error}).` };
    return { ok: true, dry: again };
  }
}
