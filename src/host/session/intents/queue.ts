// Queue intents. Pi has no command to change one queued message, so the queue is taken out with `clear_queue`
// and put back in order with the change applied.

import type { PiConnection } from "../../ports";
import { done, fail, type HandlerTable, type SessionContext, withConnection } from "./context";

async function rewriteQueue(
  ctx: SessionContext,
  connection: PiConnection,
  id: string,
  change: (text: string) => string | null,
): Promise<boolean> {
  const found = ctx.queue.find(id);
  if (!found) return false;
  const cleared = await connection.request("clear_queue", {});
  const steering = [...cleared.steering];
  const followUp = [...cleared.followUp];
  const list = found.via === "steer" ? steering : followUp;
  // The item is matched by text first (Pi may have delivered earlier items meanwhile), then by position.
  let at = list.indexOf(found.item.text);
  if (at === -1 && found.index < list.length) at = found.index;
  if (at !== -1) {
    const next = change(list[at] ?? "");
    if (next === null) list.splice(at, 1);
    else list[at] = next;
  }
  for (const text of steering) {
    if (text.trim() !== "") await connection.request("prompt", { message: text, streamingBehavior: "steer" });
  }
  for (const text of followUp) {
    if (text.trim() !== "") await connection.request("prompt", { message: text, streamingBehavior: "followUp" });
  }
  return at !== -1;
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
