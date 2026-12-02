import type { SessionEntry } from "@shared/protocol/pi-rpc";
import type { AssistantRowVM, RowVM, ToolBlockVM, UserRowVM } from "@shared/protocol/viewmodel";
import { UI_LIMITS } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { BodyStore } from "./bodies";
import { buildTranscript } from "./entries";
import { assistantEntry, entry, toolResultEntry, usage, userEntry } from "./testing/events";
import { pageStart } from "./transcript";

const ctx = () => ({ cwd: "/work/app", home: "/home/dev", bodies: new BodyStore() });

function tool(row: RowVM | undefined, index = 0) {
  const blocks = (row as AssistantRowVM).blocks.filter((b): b is ToolBlockVM => b.kind === "tool");
  return blocks[index]?.call;
}

describe("buildTranscript", () => {
  it("maps the active branch to rows and attaches tool results to their calls", () => {
    const entries: SessionEntry[] = [
      entry("m0", null, { type: "model_change", provider: "local", modelId: "qwen" }),
      entry("sys", "m0", {
        type: "message",
        message: {
          role: "system",
          content: "",
          sections: { preamble: "You are Pi." },
          toolsAdded: [{ name: "read", description: "Read", parameters: {} }],
          timestamp: 1,
        },
      }),
      userEntry("u1", "sys", "Read notes.txt", 2),
      assistantEntry(
        "a1",
        "u1",
        [
          { type: "thinking", thinking: "look at the file" },
          { type: "text", text: "Reading." },
          { type: "toolCall", id: "call_1", name: "read", arguments: { path: "notes.txt", offset: 1, limit: 20 } },
        ],
        { stopReason: "toolUse", timestamp: 3 },
      ),
      toolResultEntry("r1", "a1", "call_1", "read", "hello\n", false, 4),
      assistantEntry("a2", "r1", [{ type: "text", text: "It says hello." }], { timestamp: 5 }),
    ];
    const built = buildTranscript(entries, "a2", ctx());
    expect(built.rows.map((r) => [r.kind, r.id])).toEqual([
      ["system", "e:sys"],
      ["user", "e:u1"],
      ["assistant", "e:a1"],
      ["assistant", "e:a2"],
    ]);
    const call = tool(built.rows[2]);
    expect(call).toMatchObject({
      id: "call_1",
      kind: "read",
      phase: "done",
      title: "notes.txt",
      meta: "1-20",
      file: { path: "notes.txt", abs: "/work/app/notes.txt", range: { start: 1, end: 20 } },
      result: { isError: false, entryId: "r1", body: { inline: [{ t: "text", text: "hello\n" }] } },
      preview: { t: "code", text: "hello\n", startLine: 1 },
    });
    expect((built.rows[2] as AssistantRowVM).blocks[0]).toMatchObject({ kind: "thinking", done: true, estTokens: 4 });
    expect(built.toolRows.get("call_1")).toBe("e:a1");
    expect(built.entryRows.get("u1")).toBe("e:u1");
    expect(built.lastEntryId).toBe("a2");
    // The model change before the first message is setup noise, not a notice.
    expect(built.rows.some((r) => r.kind === "notice")).toBe(false);
  });

  it("shows only the active branch and marks user messages with siblings", () => {
    const entries: SessionEntry[] = [
      userEntry("u1", null, "first", 1),
      assistantEntry("a1", "u1", [{ type: "text", text: "one" }], { timestamp: 2 }),
      userEntry("u2", "a1", "branch A", 3),
      assistantEntry("a2", "u2", [{ type: "text", text: "A" }], { timestamp: 4 }),
      userEntry("u3", "a1", "branch B", 5),
      assistantEntry("a3", "u3", [{ type: "text", text: "B" }], { timestamp: 6 }),
    ];
    const built = buildTranscript(entries, "a2", ctx());
    expect(built.rows.map((r) => r.id)).toEqual(["e:u1", "e:a1", "e:u2", "e:a2"]);
    expect((built.rows[2] as UserRowVM).branch).toEqual({ index: 1, count: 2 });
    expect(built.branch.has("u3")).toBe(false);
  });

  it("places the compaction divider before the first kept entry and dims what precedes it", () => {
    const entries: SessionEntry[] = [
      userEntry("u1", null, "q1", 1),
      assistantEntry("a1", "u1", [{ type: "text", text: "r1" }], { timestamp: 2 }),
      userEntry("u2", "a1", "q2", 3),
      assistantEntry("a2", "u2", [{ type: "text", text: "r2" }], { timestamp: 4 }),
      entry("c1", "a2", { type: "compaction", summary: "## Goal", firstKeptEntryId: "u2", tokensBefore: 30_000 }),
      userEntry("u3", "c1", "q3", 5),
    ];
    const built = buildTranscript(entries, "u3", ctx());
    expect(built.rows.map((r) => [r.id, r.inContext])).toEqual([
      ["e:u1", false],
      ["e:a1", false],
      ["e:c1", undefined],
      ["e:u2", undefined],
      ["e:a2", undefined],
      ["e:u3", undefined],
    ]);
    expect(built.rows[2]).toMatchObject({
      kind: "compaction",
      summary: "## Goal",
      tokensBefore: 30_000,
      running: false,
    });
  });

  it("applies labels, session names and context edits", () => {
    const entries: SessionEntry[] = [
      userEntry("u1", null, "q1", 1),
      assistantEntry("a1", "u1", [], { stopReason: "error", errorMessage: "503", timestamp: 2 }),
      entry("x1", "a1", { type: "context_edit", targetId: "a1", replacement: null }),
      entry("l1", "x1", { type: "label", targetId: "u1", label: "start" }),
      entry("n1", "l1", { type: "session_info", name: "Refactor" }),
      entry("t1", "n1", { type: "thinking_level_change", thinkingLevel: "high" }),
    ];
    const built = buildTranscript(entries, "t1", ctx());
    expect(built.sessionName).toBe("Refactor");
    expect(built.rows[0]).toMatchObject({ id: "e:u1", label: "start" });
    expect(built.rows[1]).toMatchObject({ id: "e:a1", status: "error", error: "503", inContext: false });
    expect(built.rows[2]).toMatchObject({ kind: "notice", code: "thinkingChanged", params: { level: "high" } });
  });

  it("recognizes refusals, keeps large bodies and arguments out of the rows, and never inlines image data", () => {
    const big = "x".repeat(UI_LIMITS.inlineBodyBytes + 10);
    const content = "y".repeat(UI_LIMITS.inlineArgsBytes + 10);
    const bodies = new BodyStore();
    const entries: SessionEntry[] = [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-02T05:00:00.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          ],
          timestamp: 1,
        },
      },
      assistantEntry(
        "a1",
        "u1",
        [
          { type: "toolCall", id: "c1", name: "bash", arguments: { command: "rm -rf dist" } },
          { type: "toolCall", id: "c2", name: "bash", arguments: { command: "cat big.log" } },
          { type: "toolCall", id: "c3", name: "write", arguments: { path: "out.txt", content } },
        ],
        { stopReason: "toolUse", timestamp: 2 },
      ),
      toolResultEntry("r1", "a1", "c1", "bash", "The user rejected this command. User feedback: never", true, 3),
      toolResultEntry("r2", "r1", "c2", "bash", big, false, 4),
      toolResultEntry("r3", "r2", "c3", "write", "Wrote out.txt", false, 5),
    ];
    const built = buildTranscript(entries, "r3", { cwd: "/work/app", home: "/home/dev", bodies });
    const user = built.rows[0] as UserRowVM;
    expect(user.attachments[0]).toMatchObject({ kind: "image", image: { mime: "image/png", bytes: 5 } });
    expect(JSON.stringify(built.rows)).not.toContain("aGVsbG8=");
    const id = user.attachments[0]?.image?.id ?? "";
    expect(bodies.getImage(id)).toEqual({ mime: "image/png", dataBase64: "aGVsbG8=" });

    expect(tool(built.rows[1], 0)).toMatchObject({
      phase: "denied",
      denied: { by: "user", feedback: "never", reason: "The user rejected this command. User feedback: never" },
    });
    const deferred = tool(built.rows[1], 1)?.result?.body;
    expect(deferred).toEqual({ deferred: { key: expect.any(String), bytes: big.length } });
    if (deferred && "deferred" in deferred)
      expect(bodies.get(deferred.deferred.key)).toEqual([{ t: "text", text: big }]);
    const write = tool(built.rows[1], 2);
    expect(write?.argsText.length).toBe(UI_LIMITS.inlineArgsBytes);
    expect(write?.argsRef?.bytes).toBeGreaterThan(UI_LIMITS.inlineArgsBytes);
    expect(write?.args).toBeUndefined();
    expect(write?.title).toBe("out.txt");
  });

  it("builds the final edit diff from Pi's patch and nested calls from the record", () => {
    const patch = [
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -38,3 +38,4 @@",
      " export async function refreshToken() {",
      "-  const t = getToken();",
      "+  const t = await refresh();",
      "+  cache.set(t);",
      "   return t;",
      "",
    ].join("\n");
    const entries: SessionEntry[] = [
      userEntry("u1", null, "fix", 1),
      assistantEntry(
        "a1",
        "u1",
        [
          { type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/auth.ts", edits: [] } },
          { type: "toolCall", id: "cm", name: "codemode", arguments: { script: "a()\nb()" } },
        ],
        { stopReason: "toolUse", timestamp: 2 },
      ),
      {
        ...toolResultEntry("r1", "a1", "e1", "edit", "Applied", false, 3),
        message: {
          role: "toolResult",
          toolCallId: "e1",
          toolName: "edit",
          content: [{ type: "text", text: "Applied" }],
          details: { diff: "", patch },
          isError: false,
          timestamp: 3,
        },
      } as SessionEntry,
      {
        type: "message",
        id: "r2",
        parentId: "r1",
        timestamp: "2026-12-02T05:00:04.000Z",
        message: {
          role: "toolResult",
          toolCallId: "cm",
          toolName: "codemode",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          nestedCalls: {
            calls: [{ id: "cm/1", name: "mcp__github__create_issue", arguments: { title: "x" }, status: "ok" }],
            complete: true,
          },
          timestamp: 4,
        },
      } as SessionEntry,
    ];
    const built = buildTranscript(entries, "r2", ctx());
    const edit = tool(built.rows[1], 0);
    expect(edit?.meta).toBe("+2 −1");
    expect(edit?.preview).toMatchObject({
      t: "diff",
      final: true,
      diff: { path: "src/auth.ts", added: 2, removed: 1, firstChangedLine: 39 },
    });
    const codemode = tool(built.rows[1], 1);
    expect(codemode).toMatchObject({ title: "script (2 lines)", childrenResultsPersisted: false });
    expect(codemode?.children?.[0]).toMatchObject({
      id: "cm/1",
      kind: "mcp",
      server: "github",
      serverTool: "create_issue",
      phase: "done",
    });
    expect(built.toolRows.get("cm/1")).toBe("e:a1");
  });

  it("takes the typed text and the attachment chips back out of a reloaded message, keeping sentText exact", () => {
    const sent = [
      "Why does this fail?",
      "",
      "@src/auth.ts#L10-L11",
      "```typescript",
      "const t = getToken();",
      "if (!t) return;",
      "```",
      "",
      "@src/lib/",
      "@README.md",
      "",
      "Terminal selection (zsh):",
      "```text",
      "FAIL",
      "```",
    ].join("\n");
    const built = buildTranscript(
      [userEntry("u1", null, sent, 1), userEntry("u2", "u1", "plain\n\ntext", 2)],
      "u2",
      ctx(),
    );
    const [withChips, plain] = built.rows as UserRowVM[];
    expect(withChips?.text).toBe("Why does this fail?");
    expect(withChips?.sentText).toBe(sent);
    expect(withChips?.attachments.map((a) => [a.id, a.kind, a.label, a.path])).toEqual([
      ["e:u1:att1", "selection", "auth.ts:10-11", "src/auth.ts"],
      ["e:u1:att2", "folder", "lib/", "src/lib"],
      ["e:u1:att3", "file", "README.md", "README.md"],
      ["e:u1:att4", "terminal", "zsh", undefined],
    ]);
    expect(withChips?.attachments[0]).toMatchObject({ range: { start: 10, end: 11 }, state: "on", inline: true });
    expect(plain).toMatchObject({ text: "plain\n\ntext", sentText: "plain\n\ntext", attachments: [] });
  });

  it("reports usage and status on assistant rows", () => {
    const built = buildTranscript(
      [
        userEntry("u1", null, "q", 1),
        assistantEntry("a1", "u1", [{ type: "text", text: "a" }], { usage: usage(1200, 34), timestamp: 2 }),
      ],
      "a1",
      ctx(),
    );
    expect(built.rows[1]).toMatchObject({
      status: "stop",
      usage: { input: 1200, output: 34 },
      model: { provider: "local", id: "qwen" },
    });
  });
});

describe("pageStart", () => {
  it("keeps at most pageTurns turns and at least one", () => {
    const rows: RowVM[] = [];
    for (let i = 0; i < 70; i++) {
      rows.push({ kind: "user", id: `u${i}`, text: "q", sentText: "q", attachments: [], via: "prompt" });
      rows.push({ kind: "assistant", id: `a${i}`, blocks: [], status: "stop" });
    }
    const start = pageStart(rows, rows.length);
    expect(rows[start]?.id).toBe(`u${70 - UI_LIMITS.pageTurns}`);
    expect(pageStart(rows, start)).toBe(start - UI_LIMITS.pageTurns * 2);
    const huge: RowVM[] = [
      {
        kind: "user",
        id: "u0",
        text: "x".repeat(UI_LIMITS.pageBytes * 2),
        sentText: "",
        attachments: [],
        via: "prompt",
      },
      {
        kind: "user",
        id: "u1",
        text: "x".repeat(UI_LIMITS.pageBytes * 2),
        sentText: "",
        attachments: [],
        via: "prompt",
      },
    ];
    expect(pageStart(huge, 2)).toBe(1);
  });
});
