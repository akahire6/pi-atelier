import type { ResultBlock } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BodyStore } from "./bodies";
import { assistantMessage, toolResultMessage, userMessage } from "./testing/events";
import { LOCAL_PI_MODEL } from "./testing/fakes";
import { createHarness, NOW } from "./testing/harness";

const big = (text: string): ResultBlock[] => [{ t: "text", text: text.repeat(20_000) }];

describe("BodyStore", () => {
  it("gives the same content the same key, and keeps it once", () => {
    const store = new BodyStore();
    const a = store.body(big("a"));
    const again = store.body(big("a"));
    expect("deferred" in a && "deferred" in again && a.deferred.key === again.deferred.key).toBe(true);
    const image = store.image("AAAA", "image/png", "one.png");
    expect(store.image("AAAA", "image/png").id).toBe(image.id);
    expect(store.image("AAAA", "image/jpeg").id).not.toBe(image.id);
    expect(store.size).toEqual({ bodies: 1, images: 2 });
  });

  it("drops what a rebuild did not keep again, except the images still in use elsewhere", () => {
    const store = new BodyStore();
    const kept = store.body(big("kept"));
    const gone = store.body(big("gone"));
    const queued = store.image("QQQQ", "image/png");
    const dropped = store.image("DDDD", "image/png");
    store.beginRebuild();
    store.body(big("kept"));
    store.endRebuild([queued.id]);
    expect("deferred" in kept && store.get(kept.deferred.key)).toBeTruthy();
    expect("deferred" in gone && store.get(gone.deferred.key)).toBeUndefined();
    expect(store.getImage(queued.id)).toBeDefined();
    expect(store.getImage(dropped.id)).toBeUndefined();
  });
});

describe("BodyStore in a chat", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not grow when the session is loaded again and again", async () => {
    const h = await createHarness();
    const result = "x".repeat(20_000); // over the inline limit: deferred
    for (let i = 0; i < 40; i++) {
      h.persist(`u${i}`, userMessage(`read ${i}`, NOW + i * 10));
      h.persist(
        `a${i}`,
        assistantMessage([{ type: "toolCall", id: `t${i}`, name: "read", arguments: { path: `f${i}.txt` } } as never], {
          timestamp: NOW + i * 10 + 1,
          stopReason: "toolUse",
        }),
      );
      h.persist(`r${i}`, toolResultMessage(`t${i}`, "read", `${result}${i}`, false, NOW + i * 10 + 2));
    }
    const sizes: number[] = [];
    for (let n = 0; n < 6; n++) {
      // Pi reports a tree move (rewind, branch switch, navigation): the host reloads everything.
      h.bridge.event({ name: "tree", leafId: n % 2 === 0 ? "u0" : "r39" } as never);
      await h.settle();
      sizes.push(h.session.bodies.size.bodies);
    }
    expect(new Set(sizes).size).toBe(1);
    expect(sizes[0]).toBeGreaterThanOrEqual(40);
    h.expectMirrored();
  });

  it("keeps the images of the tray across a reload", async () => {
    const h = await createHarness({
      setup: (connection) => {
        connection.state.model = { ...LOCAL_PI_MODEL, id: "qwen-vl", input: ["text", "image"] };
      },
    });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    expect(
      await h.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: png, name: "a.png" }),
    ).toMatchObject({ ok: true });
    const chip = h.snap.tray.find((c) => c.kind === "image");
    expect(chip?.image).toBeDefined();
    h.bridge.event({ name: "tree", leafId: "other" } as never);
    await h.settle();
    expect(await h.intent({ kind: "image.get", id: chip?.image?.id ?? "" })).toMatchObject({ ok: true });
  });
});
