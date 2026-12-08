// Key → action mapping of the approval dock (design §8), as a pure function so every path is unit-tested.
//
//   1 / Enter   allow once                 2        allow and add the chosen rule
//   3 / Esc     deny                       Shift+3  deny and stop the run
//   Tab         focus the feedback field   D        open the native diff
//   J / →       next approval              K / ←    previous approval
//   A           toggle "apply to all similar"
//
// Where focus is decides which keys apply (the dock component works out the context):
//   card     the approval card itself (where the dock puts focus)
//   control  a button or checkbox inside the card: Enter / Space / Tab keep their native meaning
// Nowhere else: a key pressed while focus is in the transcript, on another button or on the page never decides
// anything (a "1" typed after clicking an answer must not run a command). The dock only points at itself there
// (`isDecisionKey`). Text fields never reach this function (the composer, the feedback field and dialog fields own
// their keys), and nothing matches during IME composition.

import type { Platform as HostPlatform } from "@shared/protocol/messages";
import { chordOf, isComposing, type KeyLike } from "../platform";

export type DockFocus = "card" | "control";

export type DockKeyAction =
  | "allow"
  | "allowRule"
  | "deny"
  | "denyAndStop"
  | "feedback"
  | "openDiff"
  | "next"
  | "previous"
  | "toggleSimilar";

export function dockKeyAction(event: KeyLike, focus: DockFocus, platform: HostPlatform): DockKeyAction | null {
  if (isComposing(event)) return null;
  const card = focus === "card";
  switch (chordOf(event, platform)) {
    case "1":
      return "allow";
    case "enter":
      return card ? "allow" : null;
    case "2":
      return "allowRule";
    case "3":
    case "escape":
      return "deny";
    case "shift+3":
      return "denyAndStop";
    case "tab":
      return card ? "feedback" : null;
    case "d":
      return "openDiff";
    case "j":
    case "arrowright":
      return "next";
    case "k":
    case "arrowleft":
      return "previous";
    case "a":
      return "toggleSimilar";
    default:
      return null;
  }
}

/**
 * The keys that decide on the focused card (`1`, `2`, `3`, Shift+3). Pressed with focus elsewhere they do nothing,
 * but the dock shows where to go (the "focus approval" keybinding).
 */
export function isDecisionKey(event: KeyLike, platform: HostPlatform): boolean {
  if (isComposing(event)) return false;
  return ["1", "2", "3", "shift+3"].includes(chordOf(event, platform));
}

/** Keys of a `select` dialog: `1`–`9` pick an option. Returns the 0-based option index or null. */
export function selectOptionKey(event: KeyLike, platform: HostPlatform, optionCount: number): number | null {
  if (isComposing(event)) return null;
  const chord = chordOf(event, platform);
  if (!/^[1-9]$/.test(chord)) return null;
  const index = Number(chord) - 1;
  return index < optionCount ? index : null;
}

/** Elements whose Enter / Space activate them natively. */
export function isActivatable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.matches("button, a[href], input, select, textarea, summary, [role='button'], [role='checkbox']"))
    return true;
  return target.isContentEditable;
}

/** True when the target belongs to a popup (menu, popover, listbox) rendered in a portal. */
export function isInPopup(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest(".pia-popup, [role='menu'], [role='listbox'], [role='dialog']") !== null;
}
