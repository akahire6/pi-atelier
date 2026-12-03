import { describe, expect, it } from "vitest";
import {
  codePointLabel,
  hasHiddenCharacters,
  isHiddenCharacter,
  isUnusualSpace,
  revealHidden,
  revealHiddenText,
} from "./hiddenChars";

const ch = (code: number) => String.fromCodePoint(code);

describe("hidden characters (security audit A-1, C-1)", () => {
  it("flags controls other than tab and newline, format characters, separators and Hangul fillers", () => {
    const hidden = [
      0x00, 0x07, 0x0b, 0x0c, 0x0d, 0x1b, 0x7f, 0x85, 0x9f, 0xad, 0x061c, 0x200b, 0x200d, 0x200e, 0x202a, 0x202e,
      0x2060, 0x2066, 0x2069, 0xfeff, 0x2028, 0x2029, 0x115f, 0x1160, 0x3164, 0xffa0, 0xe0001, 0xe0041,
    ];
    for (const code of hidden) expect({ code, hidden: isHiddenCharacter(ch(code)) }).toEqual({ code, hidden: true });
    for (const c of ["\t", "\n", " ", "a", "#", "日", "é", "😀"]) {
      expect({ c, hidden: isHiddenCharacter(c) }).toEqual({ c, hidden: false });
    }
  });

  it("tells unusual spaces apart from the ASCII space", () => {
    for (const code of [0xa0, 0x1680, 0x2000, 0x2009, 0x202f, 0x205f, 0x3000]) {
      expect({ code, unusual: isUnusualSpace(ch(code)) }).toEqual({ code, unusual: true });
    }
    expect(isUnusualSpace(" ")).toBe(false);
    expect(isUnusualSpace("\t")).toBe(false);
  });

  it("finds hidden characters anywhere in a text, including astral tag characters", () => {
    expect(hasHiddenCharacters(`ls${ch(0x0d)}#; touch m`)).toBe(true);
    expect(hasHiddenCharacters(`echo a${ch(0xe0001)}`)).toBe(true);
    expect(hasHiddenCharacters("ls -la\n\tgit status")).toBe(false);
    // An unusual space alone is not "hidden" (the shell lexer judges it by where it stands).
    expect(hasHiddenCharacters(`echo "a${ch(0x3000)}b"`)).toBe(false);
  });

  it("reveals every hidden character and unusual space as a visible label", () => {
    const rlo = ch(0x202e);
    expect(revealHidden(`X=${rlo}a${ch(0xa0)}b\tc`)).toEqual([
      { text: "X=", hidden: false },
      { text: "⟨U+202E⟩", hidden: true },
      { text: "a", hidden: false },
      { text: "⟨U+00A0⟩", hidden: true },
      { text: "b\tc", hidden: false },
    ]);
    expect(revealHiddenText(`ls${ch(0xe0041)}`)).toBe("ls⟨U+E0041⟩");
    expect(revealHidden("plain")).toEqual([{ text: "plain", hidden: false }]);
    expect(revealHidden("")).toEqual([]);
    expect(codePointLabel(ch(0x0d))).toBe("U+000D");
  });
});
