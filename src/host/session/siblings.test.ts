import type { SessionEntry } from "@shared/protocol/pi-rpc";
import { describe, expect, it } from "vitest";
import { userSiblingIndex } from "./siblings";

function entry(id: string, parentId: string | null, kind: "user" | "assistant" | "toolResult" | string, ts: number) {
  const base = { id, parentId, timestamp: new Date(ts).toISOString() };
  const roles = ["user", "assistant", "toolResult"];
  return (roles.includes(kind)
    ? { ...base, type: "message", message: { role: kind } }
    : { ...base, type: kind }) as unknown as SessionEntry;
}

describe("userSiblingIndex", () => {
  it("groups user messages by the message they follow, skipping model, thinking and label entries", () => {
    const entries = [
      entry("q1", null, "user", 1),
      entry("a1", "q1", "assistant", 2),
      entry("q2", "a1", "user", 3),
      entry("a2", "q2", "assistant", 4),
      // Rewound to a1, then the model and the thinking level changed before the resend.
      entry("mc", "a1", "model_change", 5),
      entry("tl", "mc", "thinking_level_change", 6),
      entry("q2b", "tl", "user", 7),
      entry("lb", "q2b", "label", 8),
      entry("a2b", "lb", "assistant", 9),
      // A follow-up after a tool result is not a sibling of the first prompt.
      entry("tr", "a2b", "toolResult", 10),
      entry("q3", "tr", "user", 11),
    ];
    const index = userSiblingIndex(entries);
    expect(index.get("q2")).toMatchObject({ index: 1, count: 2, group: ["q2", "q2b"] });
    expect(index.get("q2b")).toMatchObject({ index: 2, count: 2 });
    expect(index.has("q1")).toBe(false);
    expect(index.has("q3")).toBe(false);
  });

  it("orders siblings by time whatever the input order, and treats messages without a message before them as roots", () => {
    const entries = [
      entry("later", "m2", "user", 50),
      entry("m1", null, "model_change", 1),
      entry("m2", null, "session_info", 2),
      entry("first", "m1", "user", 10),
      entry("orphan", "missing", "user", 30),
    ];
    const index = userSiblingIndex(entries);
    expect(index.get("first")?.group).toEqual(["first", "orphan", "later"]);
    expect(index.get("later")).toMatchObject({ index: 3, count: 3 });
  });
});
