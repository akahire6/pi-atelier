// Pi reports its steering and follow-up queues as plain text arrays (`queue_update`). This gives the items
// stable ids across updates and tells which items left the queue (they arrive as user messages next).
//
// Pi's queue keeps the images of a queued message, but reports (and `clear_queue` returns) only the text. So the
// host keeps each queued message's images here, to show them on the item and to send them again when the queue is
// rewritten, or to give them back to the tray on Stop (correctness review F10).

import type { ImageContent } from "@shared/protocol/pi-rpc";
import type { ImageRef, QueuedVM, QueueItemId, QueueVM } from "@shared/protocol/viewmodel";
import type { PiConnection } from "../ports";

export type QueueVia = "steer" | "followUp";

export interface QueueChange {
  vm: QueueVM;
  removed: { text: string; via: QueueVia }[];
}

/** An image sent with a queued message (as the tray had it, so it can become a chip again). */
export interface QueuedImage {
  mime: string;
  /** Base64. */
  data: string;
  ref: ImageRef;
  /** The chip's label. */
  name?: string;
}

/** A queued message as the host knows it. */
export interface QueuedMessage {
  id: QueueItemId;
  text: string;
  images: QueuedImage[];
}

/** A message Pi gave back with `clear_queue`, with what the host kept for it (`known` is unset when unknown). */
export interface TakenMessage {
  text: string;
  via: QueueVia;
  images: QueuedImage[];
  known?: QueuedMessage;
}

export function imageContents(images: readonly QueuedImage[]): ImageContent[] {
  return images.map((image) => ({ type: "image", data: image.data, mimeType: image.mime }));
}

export class QueueTracker {
  private steering: QueuedVM[] = [];
  private followUp: QueuedVM[] = [];
  private counter = 0;
  /** Images of the items in the queue, by item id. */
  private readonly images = new Map<QueueItemId, QueuedImage[]>();
  /** Images of messages handed to Pi's queue whose item has not appeared yet. */
  private held: { text: string; via: QueueVia; images: QueuedImage[] }[] = [];
  /** While `clear_queue` runs: the items it removed are not deliveries (see `takeQueue`). */
  private clearing = 0;
  private removedWhileClearing: { text: string; via: QueueVia }[] = [];
  private returnedWhileClearing: { text: string; via: QueueVia }[] = [];

  get vm(): QueueVM {
    return { steering: this.steering, followUp: this.followUp };
  }

  get isEmpty(): boolean {
    return this.steering.length === 0 && this.followUp.length === 0;
  }

  /** Images the queue still refers to: those of its items, and of messages on their way into it. */
  imageIds(): string[] {
    const images = [...[...this.images.values()].flat(), ...this.held.flatMap((held) => held.images)];
    return images.map((image) => image.ref.id);
  }

  update(steering: readonly string[], followUp: readonly string[]): QueueChange {
    const removed: QueueChange["removed"] = [];
    this.steering = this.match(this.steering, steering, "steer", (text) => removed.push({ text, via: "steer" }));
    this.followUp = this.match(this.followUp, followUp, "followUp", (text) => removed.push({ text, via: "followUp" }));
    if (this.clearing > 0) {
      // Decided when `clear_queue` answers: what it returns was taken back, the rest was delivered.
      this.removedWhileClearing.push(...removed);
      return { vm: this.vm, removed: [] };
    }
    return { vm: this.vm, removed };
  }

  find(id: string): { item: QueuedVM; via: QueueVia; index: number } | undefined {
    let index = this.steering.findIndex((item) => item.id === id);
    if (index !== -1) return { item: this.steering[index] as QueuedVM, via: "steer", index };
    index = this.followUp.findIndex((item) => item.id === id);
    if (index !== -1) return { item: this.followUp[index] as QueuedVM, via: "followUp", index };
    return undefined;
  }

  /** The items of a lane as they are now, with their images. */
  lane(via: QueueVia): QueuedMessage[] {
    return (via === "steer" ? this.steering : this.followUp).map((item) => ({
      id: item.id,
      text: item.text,
      images: this.images.get(item.id) ?? [],
    }));
  }

  /** A message with images goes to Pi's queue: its item takes them when `queue_update` shows it. */
  hold(text: string, via: QueueVia, images: readonly QueuedImage[]): void {
    if (images.length === 0) return;
    this.held.push({ text, via, images: [...images] });
    if (this.held.length > 20) this.held = this.held.slice(-20);
  }

  /** The message did not stay in Pi's queue (rejected, or it started a run): forget its images. */
  release(text: string, via: QueueVia): void {
    for (let i = this.held.length - 1; i >= 0; i--) {
      const held = this.held[i];
      if (held?.text === text && held.via === via) {
        this.held.splice(i, 1);
        return;
      }
    }
  }

  clear(): void {
    this.steering = [];
    this.followUp = [];
    this.images.clear();
    this.held = [];
  }

  beginClear(): void {
    this.clearing += 1;
  }

  /**
   * `clear_queue` answered (`returned`, or undefined when it failed). Returns the items that left the queue
   * meanwhile without being returned: Pi delivered them, and their user messages follow.
   */
  endClear(returned: { text: string; via: QueueVia }[] | undefined): { text: string; via: QueueVia }[] {
    if (returned) this.returnedWhileClearing.push(...returned);
    this.clearing = Math.max(0, this.clearing - 1);
    if (this.clearing > 0) return [];
    const delivered = [...this.removedWhileClearing];
    for (const item of this.returnedWhileClearing) {
      const at = delivered.findIndex((d) => d.text === item.text && d.via === item.via);
      if (at !== -1) delivered.splice(at, 1);
    }
    this.removedWhileClearing = [];
    this.returnedWhileClearing = [];
    return delivered;
  }

  /** Keeps the ids of items that are still there (matched in order by text); new items get fresh ids. */
  private match(
    previous: readonly QueuedVM[],
    texts: readonly string[],
    via: QueueVia,
    onRemoved: (text: string) => void,
  ): QueuedVM[] {
    const pool = [...previous];
    const next: QueuedVM[] = texts.map((text) => {
      const at = pool.findIndex((item) => item.text === text);
      if (at !== -1) {
        const [kept] = pool.splice(at, 1);
        if (kept) return kept;
      }
      this.counter += 1;
      const id = `q${this.counter}`;
      const heldAt = this.held.findIndex((held) => held.text === text && held.via === via);
      const images = heldAt === -1 ? [] : (this.held.splice(heldAt, 1)[0]?.images ?? []);
      if (images.length > 0) this.images.set(id, images);
      return { id, text, images: images.map((image) => image.ref) };
    });
    for (const item of pool) {
      this.images.delete(item.id);
      onRemoved(item.text);
    }
    return next;
  }
}

/**
 * Pairs the texts Pi gave back with the items known before, by text, counting from the end of the lane: Pi
 * delivers from the front, so the items it still had are the last ones with that text. A text with no such item
 * (Pi delivered it meanwhile, or the host never saw it) has no `known`.
 */
export function pairFromEnd(texts: readonly string[], known: readonly QueuedMessage[], via: QueueVia): TakenMessage[] {
  const taken: TakenMessage[] = texts.map((text) => ({ text, via, images: [] }));
  const used = new Set<number>();
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i];
    for (let k = known.length - 1; k >= 0; k--) {
      const item = known[k];
      if (!item || used.has(k) || item.text !== text) continue;
      used.add(k);
      const entry = taken[i];
      if (entry) {
        entry.known = item;
        entry.images = item.images;
      }
      break;
    }
  }
  return taken;
}

/**
 * Takes Pi's queue back with `clear_queue`. Pi reports the emptied queue (`queue_update`) before it answers; those
 * removals are not deliveries, so they are not reported as dequeued (correctness review F16). Items that left the
 * queue meanwhile without being returned were delivered: `onDelivered` gets them.
 */
export async function takeQueue(
  connection: PiConnection,
  queue: QueueTracker,
  onDelivered: (items: { text: string; via: QueueVia }[]) => void,
): Promise<{ steering: TakenMessage[]; followUp: TakenMessage[] }> {
  // Taken before the request: the `queue_update` that `clear_queue` sends empties the tracker.
  const steer = queue.lane("steer");
  const follow = queue.lane("followUp");
  queue.beginClear();
  let returned: { text: string; via: QueueVia }[] | undefined;
  try {
    const cleared = await connection.request("clear_queue", {});
    returned = [
      ...cleared.steering.map((text) => ({ text, via: "steer" as const })),
      ...cleared.followUp.map((text) => ({ text, via: "followUp" as const })),
    ];
    return {
      steering: pairFromEnd(cleared.steering, steer, "steer"),
      followUp: pairFromEnd(cleared.followUp, follow, "followUp"),
    };
  } finally {
    const delivered = queue.endClear(returned);
    if (delivered.length > 0) onDelivered(delivered);
  }
}
