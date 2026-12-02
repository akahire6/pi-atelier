import { inlineText, toolCall } from "@shared/protocol/fixtures";
import { describe, expect, it } from "vitest";
import { defaultOpen, isPinnedInFocus, summarizeCalls } from "./density";

const read = toolCall("r", "read", "read", {
  result: { body: inlineText("x"), isError: false, estTokens: 100 },
});
const failed = toolCall("f", "bash", "bash", {
  phase: "error",
  result: { body: inlineText("boom"), isError: true, estTokens: 20 },
});
const edit = toolCall("e", "edit", "edit");
const deniedEdit = toolCall("de", "edit", "edit", { phase: "denied" });
const runningBash = toolCall("b", "bash", "bash", { phase: "running" });
const approval = toolCall("a", "bash", "bash", { phase: "approval", approvalId: "ap" });
const codemode = toolCall("c", "codemode", "codemode", {
  phase: "running",
  children: [toolCall("c/1", "mcp__x__y", "mcp", { phase: "approval" })],
});

describe("density rules (design §7.2)", () => {
  it("standard opens edits, failures, approvals and running commands only", () => {
    expect(defaultOpen(read, "standard")).toBe(false);
    expect(defaultOpen(failed, "standard")).toBe(true);
    expect(defaultOpen(edit, "standard")).toBe(true);
    expect(defaultOpen(deniedEdit, "standard")).toBe(false);
    expect(defaultOpen(runningBash, "standard")).toBe(true);
    expect(defaultOpen(approval, "standard")).toBe(true);
    expect(defaultOpen(codemode, "standard")).toBe(true);
  });

  it("verbose opens everything", () => {
    for (const call of [read, failed, edit, deniedEdit, runningBash, approval, codemode]) {
      expect(defaultOpen(call, "verbose")).toBe(true);
    }
  });

  it("focus pins edits, errors and approvals (also nested ones) and folds the rest", () => {
    expect(isPinnedInFocus(read)).toBe(false);
    expect(isPinnedInFocus(runningBash)).toBe(false);
    expect(isPinnedInFocus(failed)).toBe(true);
    expect(isPinnedInFocus(edit)).toBe(true);
    expect(isPinnedInFocus(approval)).toBe(true);
    expect(isPinnedInFocus(codemode)).toBe(true);
    expect(defaultOpen(runningBash, "focus")).toBe(false);
    expect(defaultOpen(failed, "focus")).toBe(true);
  });

  it("summarizes a turn", () => {
    expect(summarizeCalls([read, failed, runningBash, approval])).toEqual({
      count: 4,
      estTokens: 120,
      running: 1,
      failed: 1,
      waiting: 1,
    });
  });
});
