// Provisional edit / write previews (computed while the arguments stream) when no gate gives an exact one.

import type { AssistantRowVM, ToolBlockVM, ToolCallVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assistantMessage,
  blockEnds,
  ev,
  messageEnd,
  messageStart,
  streamToolCall,
  toolEnd,
  toolStart,
  userMessage,
} from "./testing/events";
import { createHarness, type Harness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

function tool(h: Harness, id: string): ToolCallVM | undefined {
  for (const row of h.rows()) {
    if (row.kind !== "assistant") continue;
    const block = (row as AssistantRowVM).blocks.find((b): b is ToolBlockVM => b.kind === "tool" && b.call.id === id);
    if (block) return block.call;
  }
  return undefined;
}

/** One run with one call, Auto mode style: no gate, so only the provisional preview exists. */
async function run(h: Harness, id: string, name: "write" | "edit", args: object, ts: number, error = false) {
  await h.intent({ kind: "send", text: `${name} ${id}`, delivery: "auto" });
  h.emit(ev.agentStart(), ev.turnStart());
  const user = userMessage(`${name} ${id}`, ts);
  h.emit(messageStart(user), messageEnd(user));
  const call = { type: "toolCall", id, name, arguments: args } as never;
  const message = assistantMessage([call], { timestamp: ts + 1, stopReason: "toolUse" });
  h.emit(messageStart(message), ...streamToolCall(0, id, name, JSON.stringify(args)));
  await h.settle();
  h.emit(...blockEnds([call]), messageEnd(message));
  await h.settle();
  const provisional = tool(h, id)?.preview;
  h.emit(toolStart(id, name, args));
  h.emit(toolEnd(id, name, error ? "Error: no space left" : "Successfully wrote", error));
  h.emit(ev.turnEnd(message), ev.agentEnd(), ev.settled());
  await h.settle();
  return { provisional, done: tool(h, id) };
}

describe("provisional previews", () => {
  it("settle when the write ends, and read the file again for the next run", async () => {
    const files: Record<string, string> = { "/work/app/a.txt": "v0\n" };
    const h = await createHarness({ files });
    const first = await run(h, "w1", "write", { path: "a.txt", content: "v1\n" }, NOW + 1_000);
    expect(first.provisional).toMatchObject({ t: "diff", final: false });
    expect(first.done).toMatchObject({
      phase: "done",
      preview: { t: "diff", final: true, diff: { added: 1, removed: 1 } },
    });
    files["/work/app/a.txt"] = "v1\n"; // what the write did on disk
    const second = await run(h, "w2", "write", { path: "a.txt", content: "v2\n" }, NOW + 5_000);
    const preview = second.done?.preview;
    const lines = preview?.t === "diff" ? preview.diff.hunks.flatMap((hunk) => hunk.lines) : [];
    expect(lines.map((line) => [line.t, line.text])).toEqual([
      ["del", "v1"],
      ["add", "v2"],
    ]);
    h.expectMirrored();
  });

  it("goes away when the call fails, and when no exact diff can be made", async () => {
    const h = await createHarness({ files: { "/work/app/a.txt": "one\n", "/work/app/b.txt": "x\n" } });
    const failed = await run(h, "w1", "write", { path: "a.txt", content: "two\n" }, NOW + 1_000, true);
    expect(failed.provisional).toMatchObject({ final: false });
    expect(failed.done?.phase).toBe("error");
    expect(failed.done?.preview).toBeUndefined();
    // An edit without Pi's patch in its result (another extension's edit tool): only the loose preview existed.
    const edit = await run(h, "e1", "edit", { path: "b.txt", edits: [{ oldText: "x", newText: "y" }] }, NOW + 5_000);
    expect(edit.provisional).toMatchObject({ final: false });
    expect(edit.done).toMatchObject({ phase: "done" });
    expect(edit.done?.preview).toBeUndefined();
    h.expectMirrored();
  });
});
