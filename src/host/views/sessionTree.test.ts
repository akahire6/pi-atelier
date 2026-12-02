import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BranchNode,
  type EntryNode,
  formatToolCall,
  pathTo,
  SessionTreeFile,
  type ShapedTree,
  shapeTree,
  type TreeFilter,
  TreeModel,
  type TreeNode,
} from "./sessionTree";
import {
  appendRecords,
  assistant,
  entry,
  header,
  removeDir,
  tempDir,
  toolResult,
  touchLater,
  user,
  writeSession,
} from "./testFixtures";

const T = (minute: number) => `2026-11-30T10:${String(minute).padStart(2, "0")}:00.000Z`;

function model(records: unknown[], homeDir = "/home/me"): TreeModel {
  const m = new TreeModel(homeDir);
  m.add(header("s", "/w"));
  for (const record of records) m.add(record);
  return m;
}

/** A compact outline: entries as their id, branch nodes as `[n]`, children indented. */
function outline(nodes: readonly TreeNode[], depth = 0): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    const mark = node.kind === "entry" ? `${node.id}${node.current ? " *" : ""}` : `[${node.children.length}]`;
    out.push(`${"  ".repeat(depth)}${mark}`);
    out.push(...outline(node.children, depth + 1));
  }
  return out;
}

function shape(m: TreeModel, filter: TreeFilter = "default", leafId?: string | null): ShapedTree {
  return shapeTree(m, { filter, ...(leafId !== undefined ? { leafId } : {}) });
}

// u1 → a1 → u2 ─┬─ a2 → u3 (B, older)
//               └─ bs (branch summary) → a3 → u4 (A, newest, current)
function branched(): TreeModel {
  return model([
    user("u1", null, T(1), "fix the token refresh"),
    assistant("a1", "u1", T(2), "looking"),
    user("u2", "a1", T(3), "add tests too"),
    assistant("a2", "u2", T(4), "cache approach"),
    user("u3", "a2", T(5), "go on"),
    entry("branch_summary", "bs", "u2", T(6), { fromId: "u3", summary: "Branch explored the cache approach." }),
    assistant("a3", "bs", T(7), "await approach"),
    user("u4", "a3", T(8), "fix the type error"),
    entry("label", "l1", "u4", T(9), { targetId: "u2", label: "wip" }),
  ]);
}

describe("shape", () => {
  it("keeps straight runs as siblings and nests only at branch points, current branch first", () => {
    const tree = shape(branched());
    expect(outline(tree.roots)).toEqual([
      "u1",
      "a1",
      "u2",
      "[2]",
      "  bs",
      "    a3",
      "    u4 *", // the label entry is hidden by the default filter, so its parent is current
      "  a2",
      "    u3",
    ]);
    const branch = tree.roots[3] as BranchNode;
    expect(branch.id).toBe("branch:u2");
    expect(branch.onActivePath).toBe(true);
    expect((branch.children[0] as EntryNode).onActivePath).toBe(true);
    expect((branch.children[1] as EntryNode).onActivePath).toBe(false);
    expect(tree.currentId).toBe("u4");
    expect(tree.leafId).toBe("l1");
  });

  it("follows the chat's leaf instead of the file's last entry", () => {
    const tree = shape(branched(), "default", "u3");
    expect(outline(tree.roots)).toEqual(["u1", "a1", "u2", "[2]", "  a2", "    u3 *", "  bs", "    a3", "    u4"]);
    expect(pathTo(tree, "u3").map((node) => node.id)).toEqual(["branch:u2", "a2", "u3"]);
    expect(tree.parents.get("a2")?.id).toBe("branch:u2");
    expect(tree.parents.get("u1")).toBeUndefined();
    // An unknown leaf falls back to the last entry.
    expect(shape(branched(), "default", "nope").leafId).toBe("l1");
  });

  it("shows labels and summaries", () => {
    const tree = shape(branched());
    const u2 = tree.nodes.get("u2") as EntryNode;
    expect(u2.label).toEqual({ label: "wip", timestamp: T(9) });
    const bs = tree.nodes.get("bs") as EntryNode;
    expect(bs.display).toEqual({ kind: "branchSummary", text: "Branch explored the cache approach." });
    expect(bs.entry.summary).toBe("Branch explored the cache approach.");
  });

  it("resolves the latest label and clears it", () => {
    const m = branched();
    m.add(entry("label", "l2", "l1", T(10), { targetId: "u2", label: "renamed" }));
    expect((shape(m).nodes.get("u2") as EntryNode).label?.label).toBe("renamed");
    m.add(entry("label", "l3", "l2", T(11), { targetId: "u2" }));
    expect((shape(m).nodes.get("u2") as EntryNode).label).toBeUndefined();
  });

  it("shows a compaction with its size and keeps its summary", () => {
    const m = model([
      user("u1", null, T(1), "start"),
      assistant("a1", "u1", T(2), "ok"),
      entry("compaction", "c1", "a1", T(3), { summary: "We did X.", firstKeptEntryId: "a1", tokensBefore: 48_200 }),
      user("u2", "c1", T(4), "continue"),
    ]);
    const c1 = shape(m).nodes.get("c1") as EntryNode;
    expect(c1.display).toEqual({ kind: "compaction", tokensBefore: 48_200 });
    expect(c1.entry.summary).toBe("We did X.");
  });

  it("makes orphans extra roots, each holding its run", () => {
    const m = model([
      user("u1", null, T(1), "one"),
      assistant("a1", "u1", T(2), "reply"),
      user("x1", "missing", T(3), "orphan"),
      assistant("x2", "x1", T(4), "orphan reply"),
    ]);
    expect(outline(shape(m).roots)).toEqual(["x1", "  x2 *", "u1", "  a1"]);
  });

  it("survives a parent cycle in a damaged file", () => {
    const m = model([user("u1", null, T(1), "one"), user("c1", "c2", T(2), "a"), user("c2", "c1", T(3), "b")]);
    const tree = shape(m);
    expect(outline(tree.roots)).toEqual(["u1"]);
    expect(tree.currentId).toBeUndefined();
  });
});

describe("filters", () => {
  // u1 → a1 (tool call only) → t1 (tool result) → a2 (text) → m1 (model change) → u2 (labeled) → a3 (aborted, no text)
  function withTools(): TreeModel {
    return model([
      user("u1", null, T(1), "read it"),
      assistant("a1", "u1", T(2), "", {
        toolCalls: [{ id: "c1", name: "read", arguments: { path: "/home/me/a.ts" } }],
      }),
      toolResult("t1", "a1", T(3), "c1", "read", "content"),
      assistant("a2", "t1", T(4), "It says hi."),
      entry("model_change", "m1", "a2", T(5), { provider: "p", modelId: "big" }),
      user("u2", "m1", T(6), "thanks"),
      entry("label", "l1", "u2", T(7), { targetId: "u2", label: "done" }),
      entry("usage", "us", "l1", T(8), { kind: "cache_warm", provider: "p", model: "big", usage: {} }),
      assistant("a3", "us", T(9), "", { stopReason: "aborted" }),
    ]);
  }

  const ids = (tree: ShapedTree) => outline(tree.roots).map((line) => line.trim().replace(" *", ""));

  it("default hides settings, usage and tool-call-only assistant messages", () => {
    expect(ids(shape(withTools(), "default"))).toEqual(["u1", "t1", "a2", "u2", "a3"]);
    const t1 = shape(withTools()).nodes.get("t1") as EntryNode;
    expect(t1.display).toEqual({ kind: "tool", text: "[read: ~/a.ts]", isError: false });
    expect((shape(withTools()).nodes.get("a3") as EntryNode).display).toEqual({ kind: "assistantAborted" });
  });

  it("no-tools also hides tool results", () => {
    expect(ids(shape(withTools(), "no-tools"))).toEqual(["u1", "a2", "u2", "a3"]);
  });

  it("user-only shows only user messages; the current marker moves to the nearest visible ancestor", () => {
    const tree = shape(withTools(), "user-only");
    expect(ids(tree)).toEqual(["u1", "u2"]);
    expect(tree.currentId).toBe("u2");
  });

  it("labeled-only shows labeled entries", () => {
    expect(ids(shape(withTools(), "labeled-only"))).toEqual(["u2"]);
  });

  it("all shows everything except usage and tool-call-only assistant messages (as Pi does)", () => {
    expect(ids(shape(withTools(), "all"))).toEqual(["u1", "t1", "a2", "m1", "u2", "l1", "a3"]);
  });

  it("keeps a tool-call-only assistant message when it is the current leaf", () => {
    const m = model([
      user("u1", null, T(1), "go"),
      assistant("a1", "u1", T(2), "", { toolCalls: [{ id: "c", name: "bash", arguments: { command: "ls" } }] }),
    ]);
    expect(ids(shape(m))).toEqual(["u1", "a1"]);
    expect(ids(shape(m, "default", "u1"))).toEqual(["u1"]);
  });

  it("counts visible entries (0 when nothing matches)", () => {
    expect(shape(withTools(), "labeled-only").visibleCount).toBe(1);
    expect(shape(model([user("u1", null, T(1), "x")]), "labeled-only").visibleCount).toBe(0);
  });
});

describe("tool call summaries", () => {
  it("formats calls the way Pi's /tree does", () => {
    expect(formatToolCall("read", { path: "/home/me/x.ts", offset: 10, limit: 5 }, "/home/me")).toBe(
      "[read: ~/x.ts:10-14]",
    );
    expect(formatToolCall("bash", { command: `echo ${"x".repeat(60)}` }, "")).toMatch(/^\[bash: echo x+\.\.\.\]$/);
    expect(formatToolCall("grep", { pattern: "foo" }, "")).toBe("[grep: /foo/ in .]");
    expect(formatToolCall("mcp_tool", { a: 1 }, "")).toBe('[mcp_tool: {"a":1}]');
  });
});

describe("reading a file incrementally", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => removeDir(dir));

  it("appends new entries and starts over after a rewrite", async () => {
    const file = writeSession(dir, "s.jsonl", [header("s", "/w"), user("u1", null, T(1), "one")]);
    const source = new SessionTreeFile(file);
    expect(await source.update()).toBe(true);
    expect(source.model.entries.map((e) => e.id)).toEqual(["u1"]);
    expect(await source.update()).toBe(false);

    appendRecords(file, [assistant("a1", "u1", T(2), "two")]);
    touchLater(file);
    expect(await source.update()).toBe(true);
    expect(source.model.entries.map((e) => e.id)).toEqual(["u1", "a1"]);

    fs.writeFileSync(file, `${JSON.stringify(header("s", "/w", { version: 2 }))}\n`);
    touchLater(file, 10);
    expect(await source.update()).toBe(true);
    expect(source.model.entries).toEqual([]);

    fs.rmSync(file);
    expect(await source.update()).toBeUndefined();
    expect(path.basename(source.file)).toBe("s.jsonl");
  });
});
