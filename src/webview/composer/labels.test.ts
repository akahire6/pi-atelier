import { describe, expect, it } from "vitest";
import { mentionLabel } from "./labels";

describe("mentionLabel", () => {
  it("names the special @ items in the webview and keeps the host's file and symbol labels", () => {
    expect(mentionLabel({ kind: "selection", label: "", detail: "src/auth.ts:38-44" })).toBe("Selection");
    expect(mentionLabel({ kind: "diagnostics", label: "", detail: "(1)" })).toBe("Problems");
    expect(mentionLabel({ kind: "terminal", label: "", detail: "zsh" })).toBe("Terminal");
    expect(mentionLabel({ kind: "file", label: "auth.ts", detail: "src/auth.ts", path: "src/auth.ts" })).toBe(
      "auth.ts",
    );
  });
});
