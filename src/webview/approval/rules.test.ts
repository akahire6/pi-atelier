import { approval } from "@shared/protocol/fixtures";
import type { SuggestedRuleVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { isLooser, needsAutoConfirmation, nextMode } from "./modes";
import { chosenRule, currentApproval, offeredRules, ruleText, similarApprovals, stepIndex } from "./rules";

const GLOB: SuggestedRuleVM = { id: "r1", scope: "session", tool: "edit", pattern: "src/**", match: "glob" };
const ANY: SuggestedRuleVM = { id: "r2", scope: "session", tool: "edit", match: "any" };
const WS: SuggestedRuleVM = { id: "r3", scope: "workspace", tool: "bash", pattern: "npm test", match: "prefix" };

describe("rules", () => {
  it("renders the exact rule text", () => {
    expect(ruleText(GLOB)).toBe("edit: src/**");
    expect(ruleText(WS)).toBe("bash: npm test");
    expect(ruleText(ANY)).toBe("edit");
  });

  it("hides workspace rules in an untrusted workspace (they would not persist)", () => {
    expect(offeredRules([GLOB, WS, ANY], true).map((r) => r.id)).toEqual(["r1", "r3", "r2"]);
    expect(offeredRules([GLOB, WS, ANY], false).map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(offeredRules([WS], false)).toEqual([]);
  });

  it("uses the chosen rule while it is offered, else the first", () => {
    expect(chosenRule([GLOB, ANY], "r2")).toBe(ANY);
    expect(chosenRule([GLOB, ANY], "r3")).toBe(GLOB);
    expect(chosenRule([GLOB, ANY], undefined)).toBe(GLOB);
    expect(chosenRule([], "r1")).toBeUndefined();
  });
});

describe("selection", () => {
  const list = [approval("a", "t1", "edit", "x"), approval("b", "t2", "bash", "y"), approval("c", "t3", "edit", "z")];

  it("keeps the selected approval, else the one at the previous position", () => {
    expect(currentApproval(list, "b", 0)).toMatchObject({ index: 1, approval: { id: "b" } });
    // "b" was resolved: the list shifts and the dock shows what is now at its position.
    expect(
      currentApproval(
        [list[0], list[2]].filter((a) => a !== undefined),
        "b",
        1,
      ),
    ).toMatchObject({
      index: 1,
      approval: { id: "c" },
    });
    expect(currentApproval(list, null, 7)).toMatchObject({ index: 2 });
    expect(currentApproval([], "a", 0)).toBeNull();
  });

  it("steps with wrap-around", () => {
    expect(stepIndex(0, 1, 3)).toBe(1);
    expect(stepIndex(2, 1, 3)).toBe(0);
    expect(stepIndex(0, -1, 3)).toBe(2);
    expect(stepIndex(0, 1, 0)).toBe(0);
  });

  it("finds similar approvals by kind", () => {
    const [first] = list;
    if (!first) throw new Error("fixture");
    expect(similarApprovals(list, first).map((a) => a.id)).toEqual(["a", "c"]);
  });
});

describe("modes", () => {
  const ALL = ["ask", "acceptEdits", "auto", "plan"] as const;

  it("cycles in the fixed order and skips Auto until it was confirmed", () => {
    expect(nextMode("ask", ALL, false)).toBe("acceptEdits");
    expect(nextMode("acceptEdits", ALL, false)).toBe("plan");
    expect(nextMode("acceptEdits", ALL, true)).toBe("auto");
    expect(nextMode("auto", ALL, true)).toBe("plan");
    expect(nextMode("plan", ALL, false)).toBe("ask");
  });

  it("only offers the modes the host allows (untrusted: Ask and Plan)", () => {
    expect(nextMode("ask", ["ask", "plan"], true)).toBe("plan");
    expect(nextMode("plan", ["ask", "plan"], true)).toBe("ask");
    expect(nextMode("ask", ["ask"], true)).toBeNull();
    expect(nextMode("ask", [], true)).toBeNull();
  });

  it("asks for confirmation only for Auto, only once", () => {
    expect(needsAutoConfirmation("auto", false)).toBe(true);
    expect(needsAutoConfirmation("auto", true)).toBe(false);
    expect(needsAutoConfirmation("acceptEdits", false)).toBe(false);
  });

  it("orders modes by what they let run without asking", () => {
    expect(isLooser("acceptEdits", "ask")).toBe(true);
    expect(isLooser("auto", "acceptEdits")).toBe(true);
    expect(isLooser("ask", "plan")).toBe(true);
    expect(isLooser("plan", "auto")).toBe(false);
    expect(isLooser("plan", "acceptEdits")).toBe(false);
    expect(isLooser("ask", "ask")).toBe(false);
  });
});
