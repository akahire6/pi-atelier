import type { SessionEntry, SessionTreeNode } from "@shared/protocol/pi-rpc";
import { describe, expect, it } from "vitest";
import { latestLeaf, siblingAt, userSiblings } from "./history";

let clock = 0;
function node(
  id: string,
  role: "user" | "assistant" | null,
  children: SessionTreeNode[] = [],
  ts?: number,
): SessionTreeNode {
  clock += 1;
  const entry = {
    id,
    parentId: null,
    timestamp: new Date(ts ?? clock * 1000).toISOString(),
    ...(role ? { type: "message", message: { role, content: id } } : { type: "model_change" }),
  } as unknown as SessionEntry;
  return { entry, children };
}

describe("session tree helpers", () => {
  // m (model change) → u1 → a1 → u2 → a2
  //                       ↘ u1b → a1b
  //                    → u1c (no answer)
  const tree: SessionTreeNode[] = [
    node("m", null, [
      node("u1", "user", [node("a1", "assistant", [node("u2", "user", [node("a2", "assistant", [], 10_000)])])]),
      node("u1b", "user", [node("a1b", "assistant", [], 20_000)]),
      node("u1c", "user", [], 5_000),
    ]),
  ];

  it("numbers user messages among the user children of the same parent", () => {
    const siblings = userSiblings(tree);
    expect(siblings.get("u1")).toEqual({ index: 1, count: 3 });
    expect(siblings.get("u1b")).toEqual({ index: 2, count: 3 });
    expect(siblings.get("u1c")).toEqual({ index: 3, count: 3 });
    expect(siblings.has("u2")).toBe(false);
  });

  it("finds a sibling by its 1-based index, and where its branch ends", () => {
    expect(siblingAt(tree, "u1", 2)?.entry.id).toBe("u1b");
    expect(siblingAt(tree, "u1b", 1)?.entry.id).toBe("u1");
    expect(siblingAt(tree, "u1", 4)).toBeUndefined();
    expect(siblingAt(tree, "missing", 1)).toBeUndefined();
    const first = siblingAt(tree, "u1b", 1);
    expect(first && latestLeaf(first).id).toBe("a2");
    const second = siblingAt(tree, "u1", 2);
    expect(second && latestLeaf(second).id).toBe("a1b");
  });

  it("treats roots as siblings of each other", () => {
    const roots = [node("r1", "user"), node("r2", "user")];
    expect(userSiblings(roots).get("r2")).toEqual({ index: 2, count: 2 });
    expect(siblingAt(roots, "r2", 1)?.entry.id).toBe("r1");
  });
});
