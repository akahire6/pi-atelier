// Intent dispatch: one handler per intent kind, assembled from the per-family modules. The `HandlerTable`
// type makes a missing kind a compile error.

import type { IntentKind, IntentOf } from "@shared/protocol/intents";
import type { IntentResult } from "../../ports";
import { approvalHandlers } from "./approval";
import { attachmentHandlers } from "./attachments";
import { errorReply, type Handler, type HandlerTable, type SessionContext } from "./context";
import { conversationHandlers } from "./conversation";
import { diffHandlers } from "./diff";
import { laterHandlers } from "./later";
import { modelHandlers } from "./model";
import { planHandlers } from "./plan";
import { queueHandlers } from "./queue";
import { rewindHandlers } from "./rewind";
import { setupHandlers } from "./setup";
import { viewHandlers } from "./view";

const HANDLERS: HandlerTable = {
  ...conversationHandlers,
  ...queueHandlers,
  ...approvalHandlers,
  ...modelHandlers,
  ...viewHandlers,
  ...setupHandlers,
  ...laterHandlers,
  ...attachmentHandlers,
  ...rewindHandlers,
  ...diffHandlers,
  ...planHandlers,
};

export async function dispatchIntent<K extends IntentKind>(
  ctx: SessionContext,
  intent: IntentOf<K>,
): Promise<IntentResult<K>> {
  const handler = HANDLERS[intent.kind as K] as Handler<K> | undefined;
  if (!handler) return { ok: false, error: { code: "invalid", message: `unknown intent ${String(intent.kind)}` } };
  try {
    return await handler(ctx, intent);
  } catch (error) {
    return errorReply(error);
  }
}

export type { SessionContext } from "./context";
export { LATER_INTENTS } from "./later";
