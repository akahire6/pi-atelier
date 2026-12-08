// Pi Atelier bridge: runs inside the Pi process (`pi --mode rpc -e bridge.mjs`) and talks to the VS Code
// host over Pi's extension-UI channel (docs/design/core.md section 4, src/shared/protocol/bridge.ts).
//
//   factory          take the bridge token from the one-time secrets file (PIA_SECRETS_FILE, read and deleted at
//                    load; see ../common/secretsFile.ts) and PIA_PROJECT_TRUST; kept on globalThis for reload
//   project_trust    answer from the host's decision
//   session_start    hello (versions, session, capabilities, tools, config)
//   tool_call        the approval gate (gate.ts), with exact edit/write previews (preview.ts)
//   tool_result      `inputChanged` events and the visible note when the user edited a proposal
//   /pia <json>      operations (ops.ts)
//   before_agent_start  the visible plan-mode notice (plan.ts)
//
// Everything fails closed: a call that should be gated is blocked whenever anything goes wrong.

import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import * as piNs from "@earendil-works/pi-coding-agent";
import {
  type Body,
  BRIDGE_COMMAND,
  BRIDGE_STATUS_KEY,
  type BridgeCapability,
  type BridgeEventBody,
  type BridgeHello,
  type BridgeSessionReason,
  type BridgeStatusMessage,
  encodeStatus,
} from "@shared/protocol/bridge";
import { version as BRIDGE_BUILD_VERSION } from "../../../package.json";
import { Gatekeeper, type ToolCallEventLike, type ToolResultEventLike } from "./gate";
import { handleOpCommand, type OpHost, type StatusChannel } from "./ops";
import { planNoticeFor, withoutWriteTools } from "./plan";
import { type ToolInfoLike, toolList } from "./policy";
import { PreviewEngine, type ToolFactories } from "./preview";
import { type BridgeState, bridgeState } from "./state";

const piApi = piNs as unknown as ToolFactories & { VERSION?: unknown };

class BridgeRuntime implements OpHost {
  readonly state: BridgeState;
  readonly bridgeVersion = BRIDGE_BUILD_VERSION;
  readonly gatekeeper: Gatekeeper;

  private ui: StatusChannel | undefined;
  private sessionCtx: ExtensionContext | undefined;
  private engine: PreviewEngine | undefined;
  private caps: BridgeCapability[] = [];
  private toolsSignature: string | undefined;
  private treeEditorText: string | undefined;

  constructor(private readonly pi: ExtensionAPI) {
    this.state = bridgeState();
    if (this.state.token === undefined) {
      process.stderr.write(
        `pi-atelier bridge: the bridge token is ${this.state.tokenProblem ?? "missing"}; every gated tool call will be blocked\n`,
      );
    }
    this.gatekeeper = new Gatekeeper({
      state: this.state,
      preview: () => this.engine,
      toolInfo: (name) => this.allTools().find((tool) => tool.name === name),
      emitEvent: (event) => this.emitEvent(event),
      log: (level, message) => this.emitEvent({ name: "log", level, message }),
    });
  }

  register(): void {
    const pi = this.pi;

    pi.on("project_trust", () => {
      const [trusted, flag] = this.state.trust.split(":") as ["yes" | "no" | "undecided", string | undefined];
      return flag === "remember" ? { trusted, remember: true } : { trusted };
    });

    pi.on("session_start", async (event, ctx) => {
      await this.onSessionStart(event.reason, ctx);
    });

    pi.on("tool_call", (event, ctx) => this.gatekeeper.onToolCall(event as unknown as ToolCallEventLike, ctx));

    pi.on(
      "tool_result",
      (event) =>
        this.gatekeeper.onToolResult(event as unknown as ToolResultEventLike) as ToolResultEventResult | undefined,
    );

    pi.on("tool_execution_end", (event) => {
      this.gatekeeper.onToolExecutionEnd(event.toolCallId);
    });

    pi.on("turn_start", () => {
      this.gatekeeper.onTurnStart();
      this.checkTools();
    });

    pi.on("agent_settled", () => {
      this.gatekeeper.clear();
      this.checkTools();
    });

    pi.on("before_agent_start", (_event, ctx) => {
      this.checkTools();
      const message = planNoticeFor(this.state.plan.active, ctx.sessionManager.getBranch());
      return message ? { message } : undefined;
    });

    pi.on("session_tree", (event) => {
      const editorText = this.treeEditorText;
      this.emitEvent({ name: "tree", leafId: event.newLeafId, ...(editorText !== undefined ? { editorText } : {}) });
    });

    pi.on("session_shutdown", () => {
      this.gatekeeper.clear();
    });

    pi.registerCommand(BRIDGE_COMMAND, {
      description: "Pi Atelier bridge operations (sent by the VS Code extension)",
      handler: (args, ctx) => handleOpCommand(args, ctx, this),
    });
  }

  // -- session ------------------------------------------------------------------------------------------

  private async onSessionStart(reason: BridgeSessionReason, ctx: ExtensionContext): Promise<void> {
    this.ui = ctx.ui;
    this.sessionCtx = ctx;
    this.state.lastReason = reason;
    this.gatekeeper.clear();

    const engine = new PreviewEngine(ctx.cwd, piApi);
    const dryRun = await engine.selfTest().catch(() => false);
    this.engine = dryRun ? engine : undefined;
    this.caps = this.detectCaps(ctx, dryRun);

    // A reload while write tools were hidden: the new runtime starts from the configured tools again.
    if (this.state.plan.active && this.state.plan.hideWriteTools) this.hideWriteTools();

    this.sendHello(ctx, reason);
  }

  private detectCaps(ctx: ExtensionContext, dryRun: boolean): BridgeCapability[] {
    const caps: BridgeCapability[] = [];
    if (dryRun) caps.push("dryRunEdit");
    // navigateTree and reload live on the command context, which only exists inside a command. Every Pi
    // version this bridge supports (>= 1.0.0) has them; the ops check again before using them.
    caps.push("navigateTree", "reload");
    if (typeof (ctx.modelRegistry as { refresh?: unknown } | undefined)?.refresh === "function")
      caps.push("refreshModels");
    if (typeof this.pi.setActiveTools === "function" && typeof this.pi.getActiveTools === "function") {
      caps.push("setActiveTools");
    }
    if (typeof this.pi.setLabel === "function") caps.push("label");
    return caps;
  }

  private sendHello(ctx: ExtensionContext, reason: BridgeSessionReason): void {
    if (this.state.token === undefined) return;
    const sessionManager = ctx.sessionManager;
    const sessionFile = sessionManager.getSessionFile();
    const tools = this.currentTools();
    this.toolsSignature = JSON.stringify(tools);
    const hello: Body<BridgeHello> = {
      t: "hello",
      bridgeVersion: this.bridgeVersion,
      ...(typeof piApi.VERSION === "string" ? { piVersion: piApi.VERSION } : {}),
      reason,
      sessionId: sessionManager.getSessionId(),
      ...(sessionFile ? { sessionFile } : {}),
      cwd: ctx.cwd,
      trusted: ctx.isProjectTrusted(),
      caps: [...this.caps],
      tools,
      config: { ...this.state.config },
    };
    this.send(hello);
  }

  // -- OpHost -------------------------------------------------------------------------------------------

  send(body: Body<BridgeStatusMessage>, channel: StatusChannel | undefined = this.ui): void {
    const token = this.state.token;
    if (token === undefined || channel === undefined) return;
    try {
      channel.setStatus(BRIDGE_STATUS_KEY, encodeStatus(body, token));
    } catch (error) {
      process.stderr.write(`pi-atelier bridge: could not send ${body.t}: ${String(error)}\n`);
    }
  }

  channel(): StatusChannel | undefined {
    return this.ui;
  }

  resendHello(): void {
    if (this.sessionCtx) this.sendHello(this.sessionCtx, this.state.lastReason);
  }

  setPlan(active: boolean, hideWriteTools: boolean): void {
    const plan = this.state.plan;
    const wasHidden = plan.active && plan.hideWriteTools;
    const willHide = active && hideWriteTools;
    plan.active = active;
    plan.hideWriteTools = willHide;
    if (willHide && !wasHidden) this.hideWriteTools();
    else if (!willHide && wasHidden) this.restoreWriteTools();
  }

  setActiveTools(names: string[]): string[] | undefined {
    if (typeof this.pi.setActiveTools !== "function") return undefined;
    this.pi.setActiveTools(names);
    return this.pi.getActiveTools();
  }

  setLabel(targetId: string, label: string | undefined): boolean {
    if (typeof this.pi.setLabel !== "function") return false;
    this.pi.setLabel(targetId, label);
    return true;
  }

  expectTreeEditorText(text: string | undefined): void {
    this.treeEditorText = text;
  }

  checkTools(): void {
    if (this.toolsSignature === undefined) return; // before the hello
    let tools: ReturnType<BridgeRuntime["currentTools"]>;
    try {
      tools = this.currentTools();
    } catch {
      return; // stale runtime
    }
    const signature = JSON.stringify(tools);
    if (signature === this.toolsSignature) return;
    this.toolsSignature = signature;
    this.emitEvent({ name: "tools", tools });
  }

  // -- helpers ------------------------------------------------------------------------------------------

  private emitEvent(event: BridgeEventBody): void {
    this.send({ t: "event", event });
  }

  private allTools(): ToolInfoLike[] {
    return this.pi.getAllTools() as unknown as ToolInfoLike[];
  }

  private currentTools() {
    return toolList(this.allTools(), this.pi.getActiveTools());
  }

  /** Plan mode with `hideWriteTools` (opt-in): remember the active set, then drop edit/write from it. */
  private hideWriteTools(): void {
    const active = this.pi.getActiveTools();
    if (this.state.plan.toolsBefore === undefined) this.state.plan.toolsBefore = active;
    this.pi.setActiveTools(withoutWriteTools(active));
  }

  /** Leaving plan mode: bring back edit/write if they were active before; keep other changes made meanwhile. */
  private restoreWriteTools(): void {
    const before = this.state.plan.toolsBefore ?? [];
    this.state.plan.toolsBefore = undefined;
    const current = this.pi.getActiveTools();
    const restore = before.filter((name) => (name === "edit" || name === "write") && !current.includes(name));
    if (restore.length > 0) this.pi.setActiveTools([...current, ...restore]);
  }
}

export default function piAtelierBridge(pi: ExtensionAPI): void {
  new BridgeRuntime(pi).register();
}
