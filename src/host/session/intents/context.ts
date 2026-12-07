// What intent handlers may use. The chat session implements it; handlers stay small and live in one module per
// intent family, so a new intent family is a new module without touching the rest.

import type { PermissionMode } from "@shared/protocol/common";
import type {
  IntentKind,
  IntentOf,
  IntentReply,
  ReplyError,
  ReplyErrorCode,
  SendDelivery,
} from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import type { IntentResult, PiConnection, SessionDeps } from "../../ports";
import { PiCommandError, PiConnectionClosedError, PiTimeoutError } from "../../ports";
import type { Approvals } from "../approvals";
import type { BodyStore } from "../bodies";
import type { ExtUi } from "../extui";
import type { QueueTracker } from "../queue";
import type { Transcript } from "../transcript";

export interface SessionContext {
  readonly cwd: string;
  /** An incognito chat (core.md §9.6): no session file, nothing written that outlives the chat. */
  readonly incognito: boolean;
  readonly deps: SessionDeps;
  readonly transcript: Transcript;
  readonly approvals: Approvals;
  readonly extui: ExtUi;
  readonly queue: QueueTracker;
  readonly bodies: BodyStore;
  /** The current model (including deltas not yet sent). */
  current(): ChatSnapshot;
  /** Starts Pi when needed and resolves with a ready connection, or the reason there is none. */
  ready(): Promise<{ ok: true; connection: PiConnection } | { ok: false; error: ReplyError }>;
  /** The live connection, without starting anything. */
  connection(): PiConnection | undefined;
  /** True while the agent runs (prompts must say how to queue). */
  isStreaming(): boolean;
  send(text: string, delivery: SendDelivery): Promise<IntentResult<"send">>;
  stop(): Promise<void>;
  runUserBash(command: string, excludeFromContext: boolean): Promise<IntentResult<"bash">>;
  compact(instructions: string | undefined): Promise<IntentResult<"compact">>;
  setAutoCompact(enabled: boolean): Promise<IntentResult<"autoCompact.set">>;
  setMode(mode: PermissionMode): Promise<IntentResult<"mode.set">>;
  setModel(provider: string, id: string): Promise<IntentResult<"model.set">>;
  setThinking(level: IntentOf<"thinking.set">["level"]): Promise<IntentResult<"thinking.set">>;
  setSessionName(name: string): Promise<IntentResult<"slash.run">>;
  restart(): Promise<IntentResult<"process.restart">>;
  retryDetect(): Promise<IntentResult<"onboarding.action">>;
  dismissOnboarding(): IntentResult<"onboarding.action">;
  /** A scan for local model servers found `count` servers (shown by the `noModel` setup). */
  noteDetectedServers(count: number): void;
  uiAction(action: UiAction): void;
}

export type Handler<K extends IntentKind> = (
  ctx: SessionContext,
  intent: IntentOf<K>,
) => Promise<IntentResult<K>> | IntentResult<K>;

export type HandlerTable = { [K in IntentKind]: Handler<K> };

/** A failed reply; assignable to the result of every intent. */
export type Failure = { ok: false; error: ReplyError };
/** The reply of an intent whose payload is `null`. */
export type Done = { ok: true; data: null };

export function ok<K extends IntentKind>(data: IntentReply<K>): IntentResult<K> {
  return { ok: true, data };
}

export function done(): Done {
  return { ok: true, data: null };
}

export function fail(code: ReplyErrorCode, message: string): Failure {
  return { ok: false, error: { code, message } };
}

/** Maps an error thrown by a Pi command to a reply. */
export function errorReply(error: unknown): Failure {
  if (error instanceof PiConnectionClosedError) return fail("notReady", error.message);
  if (error instanceof PiTimeoutError) return fail("failed", error.message);
  if (error instanceof PiCommandError) return fail("failed", `${error.command}: ${error.message}`);
  return fail("failed", error instanceof Error ? error.message : String(error));
}

/** Runs Pi commands after making sure Pi is up. Thrown errors become failures. */
export async function withConnection<R>(
  ctx: SessionContext,
  action: (connection: PiConnection) => Promise<R>,
): Promise<R | Failure> {
  const ready = await ctx.ready();
  if (!ready.ok) return { ok: false, error: ready.error };
  try {
    return await action(ready.connection);
  } catch (error) {
    return errorReply(error);
  }
}
