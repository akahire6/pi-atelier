import { describe, expect, it } from "vitest";
import { chordLabels, chordOf, createCompositionGuard, isComposing, type KeyLike, matchesChord } from "./keys";

function key(init: Partial<KeyLike> & { key: string }): KeyLike {
  return { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init };
}

describe("IME guard", () => {
  it("treats isComposing and keyCode 229 as composition", () => {
    expect(isComposing(key({ key: "Enter", isComposing: true }))).toBe(true);
    expect(isComposing(key({ key: "Process", keyCode: 229 }))).toBe(true);
    expect(isComposing(key({ key: "Enter", nativeEvent: { isComposing: true } }))).toBe(true);
    expect(isComposing(key({ key: "Enter", keyCode: 13 }))).toBe(false);
  });

  it("never matches a chord during composition", () => {
    const enter = key({ key: "Enter", code: "Enter", keyCode: 13 });
    expect(matchesChord(enter, "enter", "mac")).toBe(true);
    expect(matchesChord({ ...enter, isComposing: true }, "enter", "mac")).toBe(false);
    expect(matchesChord({ ...enter, keyCode: 229 }, "enter", "mac")).toBe(false);
    expect(matchesChord(key({ key: "1", code: "Digit1", isComposing: true }), "1", "linux")).toBe(false);
  });

  it("swallows the confirming Enter right after compositionend, but not a later one", () => {
    let now = 1000;
    const guard = createCompositionGuard(() => now, 30);
    const enter = key({ key: "Enter", code: "Enter", keyCode: 13 });
    expect(guard.isComposing(enter)).toBe(false);

    guard.onCompositionStart();
    expect(guard.isComposing(key({ key: "a", code: "KeyA" }))).toBe(true);
    expect(guard.isComposing(enter)).toBe(true);

    guard.onCompositionEnd();
    now += 5;
    expect(guard.isComposing(enter)).toBe(true);
    // Other keys right after the composition are normal.
    expect(guard.isComposing(key({ key: "a", code: "KeyA" }))).toBe(false);
    now += 100;
    expect(guard.isComposing(enter)).toBe(false);
  });
});

describe("chords", () => {
  it("maps mod to Cmd on macOS and Ctrl elsewhere", () => {
    expect(chordOf(key({ key: "Enter", metaKey: true }), "mac")).toBe("mod+enter");
    expect(chordOf(key({ key: "Enter", ctrlKey: true }), "mac")).toBe("ctrl+enter");
    expect(chordOf(key({ key: "Enter", ctrlKey: true }), "windows")).toBe("mod+enter");
    expect(chordOf(key({ key: "Tab", shiftKey: true }), "linux")).toBe("shift+tab");
    expect(chordOf(key({ key: "Enter", altKey: true }), "linux")).toBe("alt+enter");
  });

  it("reads digits from the physical key, so Shift+3 matches on any layout", () => {
    expect(chordOf(key({ key: "#", code: "Digit3", shiftKey: true }), "mac")).toBe("shift+3");
    expect(chordOf(key({ key: "£", code: "Digit3", shiftKey: true }), "linux")).toBe("shift+3");
    expect(matchesChord(key({ key: "2", code: "Numpad2" }), ["1", "2"], "mac")).toBe(true);
  });

  it("uses the typed letter for letters and does not match extra modifiers", () => {
    expect(chordOf(key({ key: "J", code: "KeyJ", shiftKey: true }), "mac")).toBe("shift+j");
    expect(matchesChord(key({ key: "d", code: "KeyD" }), "d", "mac")).toBe(true);
    expect(matchesChord(key({ key: "d", code: "KeyD", metaKey: true }), "d", "mac")).toBe(false);
  });

  it("labels chords per platform", () => {
    expect(chordLabels("mod+enter", "mac")).toEqual(["⌘", "↩"]);
    expect(chordLabels("mod+enter", "windows")).toEqual(["Ctrl", "Enter"]);
    expect(chordLabels("shift+3", "linux")).toEqual(["Shift", "3"]);
    expect(chordLabels("alt+t", "mac")).toEqual(["⌥", "T"]);
    // In the order macOS writes them: ⌃⌥⇧⌘
    expect(chordLabels("mod+ctrl+a", "mac")).toEqual(["⌃", "⌘", "A"]);
    expect(chordLabels("mod+shift+p", "mac")).toEqual(["⇧", "⌘", "P"]);
  });
});
