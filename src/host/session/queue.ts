// Pi reports its steering and follow-up queues as plain text arrays (`queue_update`). This gives the items
// stable ids across updates and tells which items left the queue (they arrive as user messages next).

import type { QueuedVM, QueueVM } from "@shared/protocol/viewmodel";

export interface QueueChange {
  vm: QueueVM;
  removed: { text: string; via: "steer" | "followUp" }[];
}

export class QueueTracker {
  private steering: QueuedVM[] = [];
  private followUp: QueuedVM[] = [];
  private counter = 0;

  get vm(): QueueVM {
    return { steering: this.steering, followUp: this.followUp };
  }

  get isEmpty(): boolean {
    return this.steering.length === 0 && this.followUp.length === 0;
  }

  update(steering: readonly string[], followUp: readonly string[]): QueueChange {
    const removed: QueueChange["removed"] = [];
    this.steering = this.match(this.steering, steering, (text) => removed.push({ text, via: "steer" }));
    this.followUp = this.match(this.followUp, followUp, (text) => removed.push({ text, via: "followUp" }));
    return { vm: this.vm, removed };
  }

  find(id: string): { item: QueuedVM; via: "steer" | "followUp"; index: number } | undefined {
    let index = this.steering.findIndex((item) => item.id === id);
    if (index !== -1) return { item: this.steering[index] as QueuedVM, via: "steer", index };
    index = this.followUp.findIndex((item) => item.id === id);
    if (index !== -1) return { item: this.followUp[index] as QueuedVM, via: "followUp", index };
    return undefined;
  }

  clear(): void {
    this.steering = [];
    this.followUp = [];
  }

  /** Keeps the ids of items that are still there (matched in order by text); new items get fresh ids. */
  private match(
    previous: readonly QueuedVM[],
    texts: readonly string[],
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
      return { id: `q${this.counter}`, text, images: [] };
    });
    for (const item of pool) onRemoved(item.text);
    return next;
  }
}
