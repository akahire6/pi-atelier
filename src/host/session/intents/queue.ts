// Queue intents. Pi has no command to change one queued message, so the queue is taken out with `clear_queue`
// and put back in order with the change applied, each message with the images it was queued with.

import type { PiConnection } from "../../ports";
import { imageContents, type TakenMessage, takeQueue } from "../queue";
import { done, fail, type HandlerTable, type SessionContext, withConnection } from "./context";

async function rewriteQueue(
  ctx: SessionContext,
  connection: PiConnection,
  id: string,
  change: (text: string) => string | null,
): Promise<boolean> {
  if (!ctx.queue.find(id)) return false;
  const taken = await takeQueue(connection, ctx.queue, (items) => ctx.transcript.noteDequeued(items));
  // Only the item itself may change. When Pi delivered it meanwhile, nothing else takes its place: no fallback to
  // its position, which would edit or drop another message (correctness review F2).
  let changed = false;
  const requeue = (list: TakenMessage[]): TakenMessage[] =>
    list.flatMap((message) => {
      if (message.known?.id !== id) return [message];
      changed = true;
      const next = change(message.text);
      return next === null ? [] : [{ ...message, text: next }];
    });
  const steering = requeue(taken.steering);
  const followUp = requeue(taken.followUp);
  for (const message of [...steering, ...followUp]) {
    if (message.text.trim() !== "") await queueAgain(ctx, connection, message);
  }
  return changed;
}

async function queueAgain(ctx: SessionContext, connection: PiConnection, message: TakenMessage): Promise<void> {
  const { text, via, images } = message;
  ctx.queue.hold(text, via, images);
  try {
    const result = await connection.request(
      "prompt",
      images.length > 0
        ? { message: text, images: imageContents(images), streamingBehavior: via }
        : { message: text, streamingBehavior: via },
    );
    if (result.disposition !== "queued") ctx.queue.release(text, via);
  } catch (error) {
    ctx.queue.release(text, via);
    throw error;
  }
}

export const queueHandlers = {
  "queue.edit": (ctx, intent) =>
    withConnection(ctx, async (connection) => {
      if (!ctx.queue.find(intent.id)) return fail("notFound", `queue item ${intent.id} is gone`);
      const changed = await rewriteQueue(ctx, connection, intent.id, () => intent.text);
      return changed ? done() : fail("notFound", `queue item ${intent.id} was delivered`);
    }),

  "queue.remove": (ctx, intent) =>
    withConnection(ctx, async (connection) => {
      if (!ctx.queue.find(intent.id)) return fail("notFound", `queue item ${intent.id} is gone`);
      const changed = await rewriteQueue(ctx, connection, intent.id, () => null);
      return changed ? done() : fail("notFound", `queue item ${intent.id} was delivered`);
    }),
} satisfies Partial<HandlerTable>;
