import { describe, expect, it } from "vitest";
import type { KeyLike } from "../platform";
import { type DockFocus, dockKeyAction, selectOptionKey } from "./keys";

function key(init: Partial<KeyLike> & { key: string }): KeyLike {
  return { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init };
}

const ONE = key({ key: "1", code: "Digit1" });
const TWO = key({ key: "2", code: "Digit2" });
const THREE = key({ key: "3", code: "Digit3" });
const HASH = key({ key: "#", code: "Digit3", shiftKey: true });
const ENTER = key({ key: "Enter", code: "Enter", keyCode: 13 });
const ESC = key({ key: "Escape", code: "Escape" });
const TAB = key({ key: "Tab", code: "Tab" });
const D = key({ key: "d", code: "KeyD" });
const J = key({ key: "j", code: "KeyJ" });
const K = key({ key: "k", code: "KeyK" });
const A = key({ key: "a", code: "KeyA" });
const RIGHT = key({ key: "ArrowRight", code: "ArrowRight" });
const LEFT = key({ key: "ArrowLeft", code: "ArrowLeft" });

describe("dockKeyAction", () => {
  it("maps the design's keys on the focused card", () => {
    const on = (event: KeyLike) => dockKeyAction(event, "card", "mac");
    expect(on(ONE)).toBe("allow");
    expect(on(ENTER)).toBe("allow");
    expect(on(TWO)).toBe("allowRule");
    expect(on(THREE)).toBe("deny");
    expect(on(ESC)).toBe("deny");
    expect(on(HASH)).toBe("denyAndStop");
    expect(on(TAB)).toBe("feedback");
    expect(on(D)).toBe("openDiff");
    expect(on(J)).toBe("next");
    expect(on(RIGHT)).toBe("next");
    expect(on(K)).toBe("previous");
    expect(on(LEFT)).toBe("previous");
    expect(on(A)).toBe("toggleSimilar");
  });

  it("takes digits from the physical key (numpad, other layouts) and accepts capitals", () => {
    expect(dockKeyAction(key({ key: "1", code: "Numpad1" }), "card", "linux")).toBe("allow");
    expect(dockKeyAction(key({ key: "&", code: "Digit1" }), "card", "windows")).toBe("allow");
    expect(dockKeyAction(key({ key: "D", code: "KeyD" }), "card", "mac")).toBe("openDiff");
  });

  it("leaves Enter and Tab to focused controls, and arrows and A to other parts of the page", () => {
    expect(dockKeyAction(ENTER, "control", "mac")).toBeNull();
    expect(dockKeyAction(TAB, "control", "mac")).toBeNull();
    expect(dockKeyAction(ONE, "control", "mac")).toBe("allow");
    expect(dockKeyAction(ESC, "control", "mac")).toBe("deny");
    expect(dockKeyAction(RIGHT, "control", "mac")).toBe("next");
    for (const focus of ["page"] satisfies DockFocus[]) {
      expect(dockKeyAction(ENTER, focus, "mac")).toBeNull();
      expect(dockKeyAction(TAB, focus, "mac")).toBeNull();
      expect(dockKeyAction(RIGHT, focus, "mac")).toBeNull();
      expect(dockKeyAction(A, focus, "mac")).toBeNull();
      expect(dockKeyAction(ONE, focus, "mac")).toBe("allow");
      expect(dockKeyAction(J, focus, "mac")).toBe("next");
    }
    expect(dockKeyAction(ENTER, "body", "mac")).toBe("allow");
    expect(dockKeyAction(TAB, "body", "mac")).toBe("feedback");
    expect(dockKeyAction(A, "body", "mac")).toBeNull();
  });

  it("never acts during IME composition", () => {
    expect(dockKeyAction({ ...ENTER, isComposing: true }, "card", "mac")).toBeNull();
    expect(dockKeyAction({ ...ONE, keyCode: 229 }, "card", "mac")).toBeNull();
    expect(dockKeyAction({ ...THREE, nativeEvent: { isComposing: true } }, "body", "mac")).toBeNull();
  });

  it("ignores chords with extra modifiers (VS Code keybindings stay with VS Code)", () => {
    expect(dockKeyAction(key({ key: "a", code: "KeyA", altKey: true }), "card", "mac")).toBeNull();
    expect(dockKeyAction(key({ key: "1", code: "Digit1", metaKey: true }), "card", "mac")).toBeNull();
    expect(dockKeyAction(key({ key: "Enter", code: "Enter", metaKey: true }), "card", "mac")).toBeNull();
    expect(dockKeyAction(key({ key: "Tab", code: "Tab", shiftKey: true }), "card", "mac")).toBeNull();
  });
});

describe("selectOptionKey", () => {
  it("maps 1–9 to options that exist", () => {
    expect(selectOptionKey(TWO, "mac", 3)).toBe(1);
    expect(selectOptionKey(key({ key: "4", code: "Digit4" }), "mac", 3)).toBeNull();
    expect(selectOptionKey(key({ key: "0", code: "Digit0" }), "mac", 10)).toBeNull();
    expect(selectOptionKey({ ...ONE, isComposing: true }, "mac", 3)).toBeNull();
    expect(selectOptionKey(D, "mac", 3)).toBeNull();
  });
});
