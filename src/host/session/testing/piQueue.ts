// Pi's steering / follow-up queue as RPC clients see it (PI/dist/core/agent-session.js): while a run is going on,
// `prompt` with `streamingBehavior` queues the message with its images and sends `queue_update`; `clear_queue`
// sends `queue_update` with the emptied queue first, then answers with the texts only. Not used by production code.

import type { ImageContent } from "@shared/protocol/pi-rpc";
import { ev } from "./events";
import type { FakeConnection } from "./fakes";

export interface PiQueueItem {
  text: string;
  via: "steer" | "followUp";
  images: ImageContent[];
}

export function simulatePiQueue(connection: FakeConnection) {
  const items: PiQueueItem[] = [];
  const lane = (via: PiQueueItem["via"]) => items.filter((item) => item.via === via).map((item) => item.text);
  const update = () => connection.emit(ev.queue(lane("steer"), lane("followUp")));
  connection.on("prompt", (params) => {
    if (!params.streamingBehavior) return { disposition: "started" };
    items.push({ text: params.message, via: params.streamingBehavior, images: params.images ?? [] });
    update();
    return { disposition: "queued" };
  });
  connection.on("clear_queue", () => {
    const cleared = { steering: lane("steer"), followUp: lane("followUp") };
    items.length = 0;
    update();
    return cleared;
  });
  return {
    items,
    /** Pi takes the first item of a lane out (its user message follows). Returns its text. */
    deliver(via: PiQueueItem["via"]): string | undefined {
      const at = items.findIndex((item) => item.via === via);
      if (at === -1) return undefined;
      const [item] = items.splice(at, 1);
      update();
      return item?.text;
    },
    brief(): string[] {
      return items.map((item) => `${item.via}:${item.text}${item.images.length > 0 ? ` +${item.images.length}` : ""}`);
    },
  };
}
