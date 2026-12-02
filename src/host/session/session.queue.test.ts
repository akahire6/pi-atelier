// Queue regressions from the correctness review (2026-12-02): F2 (edit / remove of an item Pi already delivered),
// F10 (images of queued messages) and F16 (items taken back by `clear_queue` are not deliveries).

import type { UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeIde } from "../ide/testing";
import { ev, messageEnd, messageStart, userMessage } from "./testing/events";
import { LOCAL_PI_MODEL } from "./testing/fakes";
import { createHarness, type Harness, NOW } from "./testing/harness";
import { simulatePiQueue } from "./testing/piQueue";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

/** A run is going on: "Go" was sent and its user message arrived. */
async function running(h: Harness): Promise<void> {
  await h.intent({ kind: "send", text: "Go", delivery: "auto" });
  h.emit(ev.agentStart(), ev.turnStart());
  const user = userMessage("Go", Date.now());
  h.emit(messageStart(user), messageEnd(user));
}

function requeued(h: Harness): unknown[] {
  return h.prompts().filter((p) => p.streamingBehavior);
}

describe("F2: queue edit / remove after Pi delivered the item", () => {
  it("answers notFound and leaves the other messages alone", async () => {
    const h = await createHarness();
    await running(h);
    h.emit(ev.queue([], ["A", "B"]));
    await h.settle();
    const [a] = h.snap.queue.followUp;
    // Pi has meanwhile taken "A" out (its queue_update is still on the way): clear_queue returns only "B".
    h.conn.on("clear_queue", () => ({ steering: [], followUp: ["B"] }));
    expect(await h.intent({ kind: "queue.remove", id: a?.id ?? "" })).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    expect(requeued(h)).toEqual([{ message: "B", streamingBehavior: "followUp" }]);

    h.emit(ev.queue([], ["B"]));
    h.emit(ev.queue([], ["A", "B"]));
    await h.settle();
    const [a2] = h.snap.queue.followUp;
    expect(await h.intent({ kind: "queue.edit", id: a2?.id ?? "", text: "A edited" })).toMatchObject({
      ok: false,
      error: { code: "notFound" },
    });
    expect(requeued(h).slice(-1)).toEqual([{ message: "B", streamingBehavior: "followUp" }]);
    h.expectMirrored();
  });

  it("tells identical messages apart by counting from the end (Pi delivers from the front)", async () => {
    for (const which of [0, 1]) {
      const h = await createHarness();
      await running(h);
      h.emit(ev.queue(["same", "same"], []));
      await h.settle();
      const item = h.snap.queue.steering[which];
      // The first one was delivered meanwhile.
      h.conn.on("clear_queue", () => ({ steering: ["same"], followUp: [] }));
      const result = await h.intent({ kind: "queue.remove", id: item?.id ?? "" });
      if (which === 0) {
        // Removing the delivered one must not drop the other.
        expect(result).toMatchObject({ ok: false, error: { code: "notFound" } });
        expect(requeued(h)).toEqual([{ message: "same", streamingBehavior: "steer" }]);
      } else {
        // The one Pi still has is the last one.
        expect(result).toEqual({ ok: true, data: null });
        expect(requeued(h)).toEqual([]);
      }
      await h.session.dispose();
    }
  });
});

describe("F10: images of queued messages", () => {
  it("keeps them through queue edits and removals, and puts them back in the tray on Stop", async () => {
    const ide = new FakeIde();
    const h = await createHarness({
      ide,
      setup: (connection) => {
        connection.state.model = { ...LOCAL_PI_MODEL, input: ["text", "image"] };
      },
    });
    const pi = simulatePiQueue(h.conn);
    await running(h);
    expect((await h.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: PNG, name: "shot.png" })).ok).toBe(
      true,
    );
    await h.intent({ kind: "send", text: "look at this screenshot", delivery: "followUp" });
    await h.intent({ kind: "send", text: "and then run the tests", delivery: "followUp" });
    expect(pi.brief()).toEqual(["followUp:look at this screenshot +1", "followUp:and then run the tests"]);
    expect(h.snap.tray).toEqual([]);
    expect(h.snap.queue.followUp.map((item) => item.images.length)).toEqual([1, 0]);

    const other = h.snap.queue.followUp[1]?.id ?? "";
    expect(await h.intent({ kind: "queue.remove", id: other })).toEqual({ ok: true, data: null });
    expect(pi.brief()).toEqual(["followUp:look at this screenshot +1"]);
    expect(pi.items[0]?.images[0]).toEqual({ type: "image", data: PNG, mimeType: "image/png" });

    const shot = h.snap.queue.followUp[0]?.id ?? "";
    expect(await h.intent({ kind: "queue.edit", id: shot, text: "look at this screenshot, please" })).toEqual({
      ok: true,
      data: null,
    });
    expect(pi.brief()).toEqual(["followUp:look at this screenshot, please +1"]);
    expect(h.snap.queue.followUp[0]?.images).toHaveLength(1);

    await h.intent({ kind: "abort" });
    h.emit(ev.agentEnd(), ev.settled(true));
    await h.settle();
    expect(pi.items).toEqual([]);
    expect(h.uiActions).toContainEqual({ t: "setDraft", text: "look at this screenshot, please" });
    expect(h.snap.tray).toMatchObject([{ kind: "image", label: "shot.png", state: "on" }]);
    h.expectMirrored();
  });
});

describe("F16: messages taken back by clear_queue", () => {
  it("are not labelled as steered when the user sends them again", async () => {
    const h = await createHarness();
    simulatePiQueue(h.conn);
    await running(h);
    await h.intent({ kind: "send", text: "also run tests", delivery: "steer" });
    expect(h.snap.queue.steering.map((item) => item.text)).toEqual(["also run tests"]);
    await h.intent({ kind: "abort" });
    h.emit(ev.agentEnd(), ev.settled(true));
    await h.settle();
    expect(h.uiActions).toContainEqual({ t: "setDraft", text: "also run tests" });

    // The user presses Enter on the restored draft: a fresh prompt, not a steer.
    await h.intent({ kind: "send", text: "also run tests", delivery: "auto" });
    h.emit(ev.agentStart(), ev.turnStart());
    const user = userMessage("also run tests", Date.now());
    h.emit(messageStart(user), messageEnd(user));
    await h.settle();
    expect(h.lastRow("user")).toMatchObject({ text: "also run tests", via: "prompt" });
  });

  it("still label a message Pi delivered while the queue was being cleared", async () => {
    const h = await createHarness();
    await running(h);
    h.emit(ev.queue(["first", "second"], []));
    await h.settle();
    h.conn.on("clear_queue", () => {
      h.emit(ev.queue(["second"], [])); // "first" was delivered just before
      h.emit(ev.queue([], []));
      return { steering: ["second"], followUp: [] };
    });
    await h.intent({ kind: "abort" });
    const delivered = userMessage("first", Date.now());
    h.emit(messageStart(delivered), messageEnd(delivered));
    await h.settle();
    expect((h.lastRow("user") as UserRowVM).via).toBe("steer");

    h.emit(ev.agentEnd(), ev.settled(true));
    await h.settle();
    await h.intent({ kind: "send", text: "second", delivery: "auto" });
    h.emit(ev.agentStart(), ev.turnStart());
    const again = userMessage("second", Date.now());
    h.emit(messageStart(again), messageEnd(again));
    await h.settle();
    expect((h.lastRow("user") as UserRowVM).via).toBe("prompt");
  });
});
