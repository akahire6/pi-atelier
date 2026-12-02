// The `/pia <json>` command: operations RPC does not offer (docs/design/core.md 4.3).
//
// The host sends the command as an RPC `prompt`; Pi runs it immediately (even while streaming) and answers
// the prompt with `disposition: "handled"` once this handler returns, so the `result` status always arrives
// before that response. The handler never throws: failures become `ok: false` results.

import {
  type Body,
  type BridgeConfig,
  type BridgeOp,
  type BridgeOpResultMap,
  type BridgeResult,
  type BridgeStatusMessage,
  mergeBridgeConfig,
  parseOp,
} from "@shared/protocol/bridge";
import type { BridgeState } from "./state";

/** What the handler needs from the command context (`ExtensionCommandContext`). */
export interface OpContextLike {
  isIdle(): boolean;
  readonly sessionManager: {
    getEntry(id: string): unknown;
    getLeafId(): string | null;
  };
  readonly modelRegistry?: { refresh?: () => Promise<unknown> };
  navigateTree?: (
    targetId: string,
    options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
  ) => Promise<{ cancelled: boolean }>;
  reload?: () => Promise<void>;
}

/** What the handler needs from the bridge runtime. */
export interface OpHost {
  readonly state: BridgeState;
  readonly bridgeVersion: string;
  /** Sends a status message. `channel` is a UI captured before `reload` invalidated the context. */
  send(body: Body<BridgeStatusMessage>, channel?: StatusChannel): void;
  /** Captures the status channel of the current context (survives `reload`). */
  channel(): StatusChannel | undefined;
  resendHello(): void;
  setPlan(active: boolean, hideWriteTools: boolean): void;
  /** Applies the active tool set and returns it as Pi reports it afterwards; undefined when unsupported. */
  setActiveTools(names: string[]): string[] | undefined;
  /** Sets or clears a label; false when unsupported. */
  setLabel(targetId: string, label: string | undefined): boolean;
  /** Text the next `tree` event carries (the prompt of a user message we navigate away from). */
  expectTreeEditorText(text: string | undefined): void;
  /** Re-checks the tool list and reports a change. */
  checkTools(): void;
}

export interface StatusChannel {
  setStatus(key: string, text: string | undefined): void;
}

type OpOutcome = { ok: true; data?: unknown } | { ok: false; error: string };

const ok = <N extends keyof BridgeOpResultMap>(data: BridgeOpResultMap[N]): OpOutcome => ({ ok: true, data });
const fail = (error: string): OpOutcome => ({ ok: false, error });

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .filter((block): block is { type: "text"; text: string } => {
      const b = block as { type?: unknown; text?: unknown } | null;
      return !!b && b.type === "text" && typeof b.text === "string";
    })
    .map((block) => block.text)
    .join("");
}

/**
 * The text Pi puts back into the editor when it navigates to this entry: a user message or a custom
 * message moves the leaf to its parent and returns the message text (agent-session.js navigateTree).
 */
export function editorTextOf(entry: unknown): string | undefined {
  const e = entry as { type?: unknown; message?: { role?: unknown; content?: unknown }; content?: unknown } | null;
  if (!e) return undefined;
  if (e.type === "message" && e.message?.role === "user") return textOf(e.message.content);
  if (e.type === "custom_message") return textOf(e.content);
  return undefined;
}

/** Extracts the op id from an envelope that failed validation, so the host can still be told. */
function salvageId(args: string): string | undefined {
  try {
    const value = JSON.parse(args.trim()) as { id?: unknown };
    return typeof value.id === "string" && value.id.length > 0 ? value.id : undefined;
  } catch {
    return undefined;
  }
}

export async function handleOpCommand(args: string, ctx: OpContextLike, host: OpHost): Promise<void> {
  const token = host.state.token;
  if (token === undefined) return; // Not configured: nothing can be answered in a way the host would accept.

  const parsed = parseOp(args, token);
  if (!parsed.ok) {
    const detail = `${parsed.error}${parsed.detail ? ` (${parsed.detail})` : ""}`;
    // A wrong token or version is not answered: the sender is not our host.
    if (parsed.error === "bad-token" || parsed.error === "bad-version") {
      host.send({ t: "event", event: { name: "log", level: "warning", message: `Ignored /pia op: ${detail}` } });
      return;
    }
    const id = salvageId(args);
    if (id !== undefined) host.send({ t: "result", id, ok: false, error: `Invalid op: ${detail}` });
    else host.send({ t: "event", event: { name: "log", level: "warning", message: `Ignored /pia op: ${detail}` } });
    return;
  }

  const { id, op } = parsed.value;
  const firstOp = !host.state.opSeen;
  host.state.opSeen = true;

  // `reload` replaces the runtime: capture the status channel now, the context is stale afterwards.
  const channel = host.channel();
  let outcome: OpOutcome;
  try {
    outcome = await runOp(op, ctx, host, firstOp);
  } catch (error) {
    outcome = fail(errorText(error));
  }
  const result: Body<BridgeResult> = outcome.ok
    ? { t: "result", id, ok: true, ...(outcome.data !== undefined ? { data: outcome.data } : {}) }
    : { t: "result", id, ok: false, error: outcome.error };
  host.send(result, channel);
}

async function runOp(op: BridgeOp, ctx: OpContextLike, host: OpHost, firstOp: boolean): Promise<OpOutcome> {
  switch (op.name) {
    case "ping":
      // The host sends no op before the first hello. A `ping` as the very first op is its probe for a hello
      // it may have missed (Pi emits the startup hello before it reads stdin), so say hello again.
      if (firstOp) host.resendHello();
      return ok<"ping">({ bridgeVersion: host.bridgeVersion });

    case "config": {
      const config: BridgeConfig = mergeBridgeConfig(host.state.config, op.config);
      host.state.config = config;
      return ok<"config">({ config: { ...config } });
    }

    case "plan":
      host.setPlan(op.active, op.hideWriteTools ?? false);
      host.checkTools();
      return ok<"plan">({ active: host.state.plan.active });

    case "navigate": {
      if (typeof ctx.navigateTree !== "function") return fail("Tree navigation is not available in this Pi version.");
      if (!ctx.isIdle()) return fail("Tree navigation is only possible while the agent is idle.");
      const entry = ctx.sessionManager.getEntry(op.targetId);
      if (!entry) return fail(`Entry ${op.targetId} not found.`);
      const editorText = editorTextOf(entry);
      host.expectTreeEditorText(editorText);
      try {
        const options: {
          summarize?: boolean;
          customInstructions?: string;
          replaceInstructions?: boolean;
          label?: string;
        } = {};
        if (op.summarize !== undefined) options.summarize = op.summarize;
        if (op.customInstructions !== undefined) options.customInstructions = op.customInstructions;
        if (op.replaceInstructions !== undefined) options.replaceInstructions = op.replaceInstructions;
        if (op.label !== undefined) options.label = op.label;
        const result = await ctx.navigateTree(op.targetId, options);
        const data: BridgeOpResultMap["navigate"] = {
          cancelled: result.cancelled,
          leafId: ctx.sessionManager.getLeafId(),
        };
        if (!result.cancelled && editorText !== undefined) data.editorText = editorText;
        return ok<"navigate">(data);
      } finally {
        host.expectTreeEditorText(undefined);
      }
    }

    case "reload":
      if (typeof ctx.reload !== "function") return fail("Reload is not available in this Pi version.");
      if (!ctx.isIdle()) return fail("Reload is only possible while the agent is idle.");
      // A new runtime (and, if the bridge still loads, a new hello) is in place when this returns.
      await ctx.reload();
      return ok<"reload">({});

    case "refreshModels": {
      const refresh = ctx.modelRegistry?.refresh;
      if (typeof refresh !== "function") return fail("Refreshing models is not available in this Pi version.");
      await refresh.call(ctx.modelRegistry);
      return ok<"refreshModels">({});
    }

    case "tools.set": {
      const active = host.setActiveTools(op.active);
      if (active === undefined) return fail("Changing the active tools is not available in this Pi version.");
      host.checkTools();
      return ok<"tools.set">({ active });
    }

    case "label":
      if (!ctx.sessionManager.getEntry(op.targetId)) return fail(`Entry ${op.targetId} not found.`);
      if (!host.setLabel(op.targetId, op.label)) return fail("Labels are not available in this Pi version.");
      return ok<"label">({});

    default: {
      const unknown: never = op;
      return fail(`Unknown op ${JSON.stringify(unknown)}`);
    }
  }
}
