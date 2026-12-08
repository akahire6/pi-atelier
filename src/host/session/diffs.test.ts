import { describe, expect, it } from "vitest";
import { BodyStore } from "./bodies";
import { applyEditsLoosely, DIFF_BUDGET_CHARS, diffContents, diffMeta, diffSummary } from "./diffs";
import { buildResult, deriveView, recognizeDenial } from "./tools";

const target = { path: "src/a.ts", abs: "/w/src/a.ts" };

describe("diffContents", () => {
  it("produces hunks with line numbers", () => {
    const before = "a\nb\nc\nd\ne\n";
    const after = "a\nb\nC\nd\ne\nf\n";
    const diff = diffContents(target, before, after);
    expect(diff).toMatchObject({
      path: "src/a.ts",
      abs: "/w/src/a.ts",
      isNew: false,
      added: 2,
      removed: 1,
      firstChangedLine: 3,
    });
    const lines = diff.hunks.flatMap((h) => h.lines);
    expect(lines.find((l) => l.t === "del")).toEqual({ t: "del", text: "c", old: 3 });
    expect(lines.find((l) => l.t === "add")).toEqual({ t: "add", text: "C", new: 3 });
    expect(diffMeta(diff)).toBe("+2 −1");
    // Numbers only: the webview adds the localized hunk count.
    expect(diffSummary(diff)).toBe("+2 −1");
  });

  it("marks new files", () => {
    const diff = diffContents(target, null, "x\ny\n");
    expect(diff).toMatchObject({ isNew: true, added: 2, removed: 0 });
    expect(diff.hunks[0]).toMatchObject({ oldStart: 0, newStart: 1 });
    expect(diffMeta(diff)).toBe("+2");
  });

  it("stays within the budget", () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} ${"x".repeat(200)}`);
    const changed = lines.map((l, i) => (i % 50 === 0 ? `${l} changed` : l));
    const diff = diffContents(target, `${lines.join("\n")}\n`, `${changed.join("\n")}\n`);
    expect(diff.omittedHunks).toBeGreaterThan(0);
    const chars = diff.hunks.flatMap((h) => h.lines).reduce((n, l) => n + l.text.length, 0);
    expect(chars).toBeLessThanOrEqual(DIFF_BUDGET_CHARS);
    expect(diff.added).toBe(80);
  });

  it("applies edits loosely for previews", () => {
    expect(
      applyEditsLoosely("one two three", [
        { oldText: "two", newText: "2" },
        { oldText: "missing", newText: "x" },
      ]),
    ).toBe("one 2 three");
  });
});

describe("tool views", () => {
  const ctx = { cwd: "/w", home: "/h" };

  it("derives titles from partial arguments", () => {
    expect(deriveView("bash", "bash", { command: "npm test\n  -- auth" }, ctx)).toEqual({ title: "npm test -- auth" });
    expect(deriveView("edit", "edit", { path: "src/a.ts" }, ctx)).toEqual({
      title: "src/a.ts",
      file: { path: "src/a.ts", abs: "/w/src/a.ts" },
    });
    expect(deriveView("write", "write", { path: "/elsewhere/x" }, ctx).title).toBe("/elsewhere/x");
    expect(deriveView("mcp__gh__search", "mcp", {}, ctx).title).toBe("gh › search");
    expect(deriveView("read", "read", "not an object", ctx).title).toBe("read");
  });

  it("reads result facts", () => {
    const bodies = new BodyStore();
    const bash = buildResult(
      "bash",
      { content: [{ type: "text", text: "boom\n\nCommand exited with code 2" }], isError: true },
      bodies,
      {},
    );
    expect(bash.result.meta).toMatchObject({ exitCode: 2 });
    // Facts only: the webview builds the localized header ("exit 2") from result.meta.
    expect(bash.meta).toBeUndefined();
    const grep = buildResult(
      "grep",
      {
        content: [
          {
            type: "text",
            text: "a.ts:1: x\na.ts-2- ctx\nb.ts:9: y\n\n[100 matches limit reached. Use limit=200 for more]",
          },
        ],
        isError: false,
      },
      bodies,
      {},
    );
    expect(grep.result.meta).toMatchObject({ matches: 2, files: 2, limitReached: true });
    expect(grep.meta).toBeUndefined();
    const image = buildResult(
      "read",
      { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], isError: false },
      bodies,
      {},
    );
    expect(image.result.body).toEqual({
      inline: [{ t: "image", image: { id: expect.any(String), mime: "image/png", bytes: 3 } }],
    });
    expect(image.result.estTokens).toBe(1200);
    const trimmed = buildResult(
      "other",
      {
        content: [{ type: "text", text: "x [truncated by pi-atelier: ~50/~900 tokens. Full: /tmp/x]" }],
        isError: false,
      },
      bodies,
      {},
    );
    expect(trimmed.result.meta?.trimmed).toEqual({ shownTokens: 50, totalTokens: 900 });
  });

  it("recognizes our refusal texts", () => {
    expect(recognizeDenial("The user rejected this edit.")).toEqual({ by: "user" });
    expect(recognizeDenial("Plan mode is active: files cannot be changed.")).toEqual({ by: "plan" });
    expect(recognizeDenial("This command is blocked by a rule the user set. Do not retry it.")).toEqual({
      by: "policy",
    });
    expect(recognizeDenial("ENOENT")).toBeUndefined();
  });
});
