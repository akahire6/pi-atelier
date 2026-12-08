// Keyboard helpers. The IME guard is a hard requirement (design §9): while text is being composed with an input
// method (Japanese, Chinese, Korean …), no key may send, navigate a popup or trigger a shortcut.

import type { Platform as HostPlatform } from "@shared/protocol/messages";

/** The parts of a keyboard event the helpers read (DOM `KeyboardEvent` and React's synthetic event both fit). */
export interface KeyLike {
  key: string;
  code?: string;
  keyCode?: number;
  isComposing?: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  /** React synthetic events expose the DOM event here. */
  nativeEvent?: { isComposing?: boolean };
}

/**
 * True while an IME composition is in progress. Chromium reports `isComposing` on the native event and
 * `keyCode` 229 ("Process") for keys the IME consumes, including the Enter that confirms a conversion.
 */
export function isComposing(event: KeyLike): boolean {
  return event.isComposing === true || event.nativeEvent?.isComposing === true || event.keyCode === 229;
}

/**
 * Tracks composition events for one element, to also swallow the key event that arrives right after
 * `compositionend` (WebKit and some Chromium IMEs deliver the confirming Enter as a normal keydown after it).
 * Wire `onCompositionStart` / `onCompositionEnd` to the element and ask `isComposing(event)` in `onKeyDown`.
 */
export interface CompositionGuard {
  onCompositionStart(): void;
  onCompositionEnd(): void;
  isComposing(event: KeyLike): boolean;
}

export function createCompositionGuard(now: () => number = () => performance.now(), graceMs = 30): CompositionGuard {
  let composing = false;
  let endedAt = Number.NEGATIVE_INFINITY;
  return {
    onCompositionStart() {
      composing = true;
    },
    onCompositionEnd() {
      composing = false;
      endedAt = now();
    },
    isComposing(event) {
      if (composing || isComposing(event)) return true;
      // The confirming Enter right after compositionend (same task, within a few ms) still belongs to the IME.
      return event.key === "Enter" && now() - endedAt < graceMs;
    },
  };
}

/** True when the event target is a place where typing text is expected. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    return (
      !target.readOnly &&
      !target.disabled &&
      !["button", "checkbox", "radio", "range", "submit", "reset"].includes(target.type)
    );
  }
  return target.getAttribute("role") === "textbox";
}

// ---------------------------------------------------------------------------------------------
// Chords
// ---------------------------------------------------------------------------------------------

/**
 * A chord is written like `"mod+enter"`, `"shift+tab"`, `"alt+t"`, `"shift+3"`, `"escape"`:
 * modifiers in the order mod, ctrl, alt, shift, then the key. `mod` is Cmd on macOS and Ctrl elsewhere;
 * `ctrl` is only used on macOS for the physical Control key. Keys are lower case `KeyboardEvent.key` names,
 * except digits, which are taken from the physical key (`shift+3` matches whatever Shift+3 types).
 */
export type Chord = string;

function keyName(event: KeyLike): string {
  const code = event.code ?? "";
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code);
  if (digit?.[1]) return digit[1];
  if (event.key === " ") return "space";
  return event.key.toLowerCase();
}

/** The chord an event represents on the given platform. */
export function chordOf(event: KeyLike, platform: HostPlatform): Chord {
  const parts: string[] = [];
  const mac = platform === "mac";
  if (mac ? event.metaKey : event.ctrlKey) parts.push("mod");
  if (mac && event.ctrlKey) parts.push("ctrl");
  if (!mac && event.metaKey) parts.push("meta");
  if (event.altKey) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  parts.push(keyName(event));
  return parts.join("+");
}

/** True when the event is exactly `chord` (extra modifiers do not match). Never true during IME composition. */
export function matchesChord(event: KeyLike, chord: Chord | readonly Chord[], platform: HostPlatform): boolean {
  if (isComposing(event)) return false;
  const actual = chordOf(event, platform);
  return typeof chord === "string" ? actual === chord : chord.includes(actual);
}

const MAC_SYMBOLS: Record<string, string> = {
  mod: "⌘",
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
  enter: "↩",
  escape: "Esc",
  backspace: "⌫",
  tab: "⇥",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
};

const OTHER_NAMES: Record<string, string> = {
  mod: "Ctrl",
  meta: "Win",
  alt: "Alt",
  shift: "Shift",
  enter: "Enter",
  escape: "Esc",
  backspace: "Backspace",
  tab: "Tab",
  space: "Space",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
};

/** macOS writes modifiers in this order: ⌃⌥⇧⌘. */
const MAC_MODIFIER_ORDER = ["ctrl", "alt", "shift", "mod"];

/** The labels to show for a chord, one per key (`["⌘", "↩"]` on macOS, `["Ctrl", "Enter"]` elsewhere). */
export function chordLabels(chord: Chord, platform: HostPlatform): string[] {
  let parts = chord.split("+");
  if (platform === "mac") {
    const rank = (part: string) => MAC_MODIFIER_ORDER.indexOf(part);
    parts = [...parts.slice(0, -1).sort((a, b) => rank(a) - rank(b)), ...parts.slice(-1)];
  }
  return parts.map((part) => {
    const table = platform === "mac" ? MAC_SYMBOLS : OTHER_NAMES;
    const known = table[part];
    if (known) return known;
    return part.length === 1 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1);
  });
}
