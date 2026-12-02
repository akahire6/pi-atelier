import { describe, expect, it } from "vitest";
import type { DiffDecision } from "../ports";
import { DiffDocuments, fileNameOf } from "./documents";

const text = (data: Uint8Array | undefined) => (data === undefined ? undefined : new TextDecoder().decode(data));

describe("DiffDocuments", () => {
  it("serves a proposal as a read-only current side and an editable proposed side", () => {
    const docs = new DiffDocuments(() => 1_000);
    const decisions: DiffDecision[] = [];
    const diff = docs.open({
      path: "/work/src/app.ts",
      before: "old\n",
      after: "new\n",
      title: "src/app.ts",
      approvalId: "ap1",
      key: "k1/ap1",
      onDecision: (d) => decisions.push(d),
    });
    expect(diff).toMatchObject({ proposal: true, decided: false, title: "src/app.ts" });
    expect(diff.left).toMatch(/^\/\d+\/current\/app\.ts$/);
    expect(diff.right).toMatch(/^\/\d+\/proposed\/app\.ts$/);
    expect(text(docs.read(diff.left))).toBe("old\n");
    expect(text(docs.read(diff.right))).toBe("new\n");
    expect(docs.stat(diff.left)).toMatchObject({ readonly: true, size: 4 });
    expect(docs.stat(diff.right)).toMatchObject({ readonly: false });
    expect(docs.write(diff.left, new Uint8Array([1]))).toBe("readonly");
    expect(docs.write("/nope", new Uint8Array([1]))).toBe("notFound");
    expect(docs.diffOf(diff.right)?.key).toBe("k1/ap1");
    expect(decisions).toEqual([]);
  });

  it("reports accept once, with the user's text only when it differs from the proposal", () => {
    const docs = new DiffDocuments();
    const decisions: DiffDecision[] = [];
    const open = (key: string) =>
      docs.open({
        path: "a.txt",
        before: "x",
        after: "proposed\n",
        title: "a.txt",
        key,
        onDecision: (d) => decisions.push(d),
      });
    const a = open("a");
    expect(docs.decide(a.key, true, "proposed\n")).toBe(true);
    expect(docs.decide(a.key, true, "again")).toBe(false);
    const b = open("b");
    // Saved edits count when the editor's text is not available.
    const changed = new Map<string, number>();
    docs.onDidChange((paths) => {
      for (const p of paths) changed.set(p, (changed.get(p) ?? 0) + 1);
    });
    expect(docs.write(b.right, new TextEncoder().encode("mine\n"))).toBe("ok");
    expect(changed.get(b.right)).toBe(1);
    docs.decide(b.key, true);
    const c = open("c");
    docs.decide(c.key, true, "typed but unsaved\n");
    const d = open("d");
    docs.decide(d.key, false, "ignored");
    expect(decisions).toEqual([
      { accept: true },
      { accept: true, content: "mine\n" },
      { accept: true, content: "typed but unsaved\n" },
      { accept: false },
    ]);
  });

  it("refreshes an undecided proposal with the same key in place, and replaces a decided one", () => {
    const docs = new DiffDocuments();
    const first = docs.open({ path: "a.txt", before: "1", after: "2", title: "a", key: "k", onDecision: () => {} });
    const again = docs.open({ path: "a.txt", before: "1b", after: "2b", title: "a", key: "k", onDecision: () => {} });
    expect(again.right).toBe(first.right);
    expect(text(docs.read(first.left))).toBe("1b");
    docs.decide("k", false);
    const third = docs.open({ path: "a.txt", before: "1", after: "3", title: "a", key: "k", onDecision: () => {} });
    expect(third.right).not.toBe(first.right);
    expect(docs.read(first.right)).toBeUndefined();
  });

  it("refreshes only an open, undecided proposal in place, and reports it to the provider", () => {
    const docs = new DiffDocuments();
    const decisions: DiffDecision[] = [];
    const request = (after: string, onDecision?: (d: DiffDecision) => void) => ({
      path: "a.txt",
      before: `before ${after}`,
      after,
      title: "a",
      key: "k",
      ...(onDecision ? { onDecision } : {}),
    });
    expect(docs.refresh(request("1", () => {}))).toBeUndefined();
    expect(docs.size).toBe(0);
    const first = docs.open(request("1", () => decisions.push({ accept: false })));
    const changed: string[] = [];
    docs.onDidChange((paths) => changed.push(...paths));
    const again = docs.refresh(request("2", (d) => decisions.push(d)));
    expect(again?.right).toBe(first.right);
    expect(changed).toEqual([first.left, first.right]);
    expect(text(docs.read(first.left))).toBe("before 2");
    expect(text(docs.read(first.right))).toBe("2");
    // The new proposal is what an accept without edits refers to, through the new callback.
    docs.decide("k", true, "2");
    expect(decisions).toEqual([{ accept: true }]);
    expect(docs.refresh(request("3", () => {}))).toBeUndefined();
    // A finished change is never "refreshed" into a proposal.
    docs.open({ path: "b", before: "", after: "x", title: "b", key: "done" });
    expect(
      docs.refresh({ path: "b", before: "", after: "y", title: "b", key: "done", onDecision: () => {} }),
    ).toBeUndefined();
  });

  it("shows finished changes read-only, closes by key and keeps a bounded number", () => {
    const docs = new DiffDocuments();
    const done = docs.open({ path: "/w/b.md", before: null, after: "# hi\n", title: "b.md", key: "t1" });
    expect(done.proposal).toBe(false);
    expect(done.left).toMatch(/\/before\/b\.md$/);
    expect(text(docs.read(done.left))).toBe("");
    expect(docs.stat(done.right)?.readonly).toBe(true);
    expect(docs.decide("t1", true)).toBe(false);
    expect(docs.close("t1")).toEqual([done.left, done.right]);
    expect(docs.read(done.left)).toBeUndefined();
    expect(docs.close("t1")).toEqual([]);
    const proposal = docs.open({ path: "p", before: "", after: "", title: "p", key: "p", onDecision: () => {} });
    for (let i = 0; i < 60; i++) docs.open({ path: `f${i}`, before: "", after: "", title: "f" });
    expect(docs.size).toBe(51);
    expect(docs.get(proposal.key)).toBeDefined();
  });

  it("keeps the file name of the path as one safe URI segment", () => {
    expect(fileNameOf("/a/b/c.test.ts")).toBe("c.test.ts");
    expect(fileNameOf("C:\\x\\y.md")).toBe("y.md");
    expect(fileNameOf("weird?#%.txt")).toBe("weird___.txt");
    expect(fileNameOf("/")).toBe("file");
  });
});
