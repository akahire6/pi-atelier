import { diff, hunk, inlineText, toolCall } from "@shared/protocol/fixtures";
import type { ToolResultMeta, ToolResultVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { formattersFor } from "../platform";
import { diffSummaryText, headerMeta } from "./labels";

const format = formattersFor("en");

function result(meta: ToolResultMeta): ToolResultVM {
  return { body: inlineText("…"), isError: false, estTokens: 1, meta };
}

describe("headerMeta", () => {
  it("writes counts from the result's facts, with English plurals and grouped numbers", () => {
    const grep = (matches: number) =>
      headerMeta(toolCall("t", "grep", "grep", { meta: "src", result: result({ matches, files: 1 }) }), format);
    expect(grep(1)).toBe("1 match");
    expect(grep(1480)).toBe("1,480 matches");
    expect(headerMeta(toolCall("t", "find", "find", { result: result({ files: 1 }) }), format)).toBe("1 file");
    expect(headerMeta(toolCall("t", "ls", "ls", { result: result({ files: 6 }) }), format)).toBe("6 entries");
    expect(headerMeta(toolCall("t", "w", "webSearch", { result: result({ results: 1 }) }), format)).toBe("1 result");
    expect(headerMeta(toolCall("t", "f", "webFetch", { result: result({ page: 1, pages: 4 }) }), format)).toBe(
      "page 1/4",
    );
    expect(headerMeta(toolCall("t", "bash", "bash", { result: result({ exitCode: 2 }) }), format)).toBe("exit 2");
  });

  it("keeps the host's raw meta when there is no count (before the result, a line range, a successful command)", () => {
    expect(headerMeta(toolCall("t", "grep", "grep", { meta: "src" }), format)).toBe("src");
    expect(headerMeta(toolCall("t", "read", "read", { meta: "1-180", result: result({ lines: 180 }) }), format)).toBe(
      "1-180",
    );
    expect(headerMeta(toolCall("t", "bash", "bash", { result: result({ exitCode: 0 }) }), format)).toBeUndefined();
  });

  it("counts a codemode script's lines and names an opaque diff", () => {
    const script = toolCall("t", "codemode", "codemode", {
      title: "const a = 1;",
      preview: { t: "code", text: "const a = 1;\nconst b = 2;\n", lang: "js" },
    });
    expect(headerMeta(script, format)).toBe("2 lines");
    const binary = toolCall("t", "write", "write", {
      meta: "",
      preview: { t: "diff", final: true, diff: diff("logo.png", [], { opaque: "binary" }) },
    });
    expect(headerMeta(binary, format)).toBe("binary file");
  });
});

describe("diffSummaryText", () => {
  it("adds the hunk count to the line counts", () => {
    const one = diff("a.ts", [hunk(1, 1, ["-a", "+b"])]);
    expect(diffSummaryText(one, format)).toBe("+1 −1 · 1 hunk");
    const two = diff("a.ts", [hunk(1, 1, ["+b"]), hunk(9, 10, ["+c"])], { omittedHunks: 1 });
    expect(diffSummaryText(two, format)).toBe("+2 · 3 hunks");
    expect(diffSummaryText(diff("big.json", [], { opaque: "tooLarge" }), format)).toBe("too large to show");
  });
});
