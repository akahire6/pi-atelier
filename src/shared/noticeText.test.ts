import { describe, expect, it } from "vitest";
import { safeNoticeText } from "./noticeText";

const VSCODE_LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/gi;

describe("safeNoticeText (audit B-2)", () => {
  it("leaves no link VS Code would read, in any of its forms", () => {
    for (const text of [
      "[Show](command:workbench.action.terminal.sendSequence?%7B%7D)",
      "[a](https://evil.example) and [b](file:///etc/passwd)",
      '[x](command:y "title")',
      "[[nested]](command:z)",
      "](](](command:q)",
    ]) {
      const safe = safeNoticeText(text);
      expect({ text, links: [...safe.matchAll(VSCODE_LINK)].length }).toEqual({ text, links: 0 });
      expect(safe).not.toContain("](");
    }
  });

  it("keeps ordinary text and shows invisible characters as labels", () => {
    expect(safeNoticeText("Pi is waiting for your approval: bash")).toBe("Pi is waiting for your approval: bash");
    expect(safeNoticeText("a [b] (c)")).toBe("a [b] (c)");
    expect(safeNoticeText(`x${String.fromCharCode(0x202e)}y`)).toBe("x⟨U+202E⟩y");
    expect(safeNoticeText("line 1\nline 2\ttab")).toBe("line 1\nline 2\ttab");
  });
});
