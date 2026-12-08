import { describe, expect, it } from "vitest";
import { pairFromEnd, type QueuedImage, QueueTracker } from "./queue";

const IMAGE: QueuedImage = { mime: "image/png", data: "AAAA", ref: { id: "img1", mime: "image/png", bytes: 3 } };

describe("QueueTracker", () => {
  it("gives a queued item the images held for its message", () => {
    const queue = new QueueTracker();
    queue.hold("look", "followUp", [IMAGE]);
    const { vm } = queue.update([], ["look", "other"]);
    expect(vm.followUp.map((item) => item.images)).toEqual([[IMAGE.ref], []]);
    expect(queue.lane("followUp")).toEqual([
      { id: vm.followUp[0]?.id, text: "look", images: [IMAGE] },
      { id: vm.followUp[1]?.id, text: "other", images: [] },
    ]);
    // Same text in the other lane does not take them.
    queue.hold("x", "steer", [IMAGE]);
    expect(queue.update([], ["look", "other", "x"]).vm.followUp[2]?.images).toEqual([]);
    queue.release("x", "steer");
    expect(queue.update(["x"], ["look", "other", "x"]).vm.steering[0]?.images).toEqual([]);
  });

  it("names the images it still refers to: held for a message, and on its items", () => {
    const queue = new QueueTracker();
    const other: QueuedImage = { ...IMAGE, ref: { ...IMAGE.ref, id: "img2" } };
    queue.hold("look", "followUp", [IMAGE]);
    queue.hold("later", "steer", [other]);
    expect(queue.imageIds().sort()).toEqual(["img1", "img2"]);
    queue.update([], ["look"]);
    expect(queue.imageIds().sort()).toEqual(["img1", "img2"]);
    queue.release("later", "steer");
    queue.update([], []);
    expect(queue.imageIds()).toEqual([]);
  });

  it("does not report items removed by clear_queue as delivered, except those it did not return", () => {
    const queue = new QueueTracker();
    queue.update(["a", "b"], ["c"]);
    queue.beginClear();
    expect(queue.update(["b"], ["c"]).removed).toEqual([]); // "a" delivered meanwhile
    expect(queue.update([], []).removed).toEqual([]);
    expect(
      queue.endClear([
        { text: "b", via: "steer" },
        { text: "c", via: "followUp" },
      ]),
    ).toEqual([{ text: "a", via: "steer" }]);
    queue.update(["d"], []);
    expect(queue.update([], []).removed).toEqual([{ text: "d", via: "steer" }]);
  });
});

describe("pairFromEnd", () => {
  it("pairs returned texts with the last known items of the same text", () => {
    const known = [
      { id: "q1", text: "same", images: [] },
      { id: "q2", text: "same", images: [IMAGE] },
      { id: "q3", text: "other", images: [] },
    ];
    const taken = pairFromEnd(["same", "other", "new"], known, "steer");
    expect(taken.map((t) => t.known?.id)).toEqual(["q2", "q3", undefined]);
    expect(taken[0]?.images).toEqual([IMAGE]);
    expect(taken.every((t) => t.via === "steer")).toBe(true);
  });
});
