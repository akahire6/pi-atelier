// Characters a reader cannot see, or sees as an ordinary space, but that change what a program does with the text.
// Shared by the shell judgement (src/shared/approval.ts: such a line always asks) and by the approval and tool cards
// (src/webview/**: shown as a visible marker). Security audit 2026-12-03, findings A-1 and C-1.
//
// Never type the escape sequences for U+2028 / U+2029 here (docs/TEAM.md): the Unicode properties cover them.

/**
 * Control characters other than tab and newline (so `\r`, `\v`, `\f` too), DEL and the C1 controls, format characters
 * (bidirectional controls, zero-width characters, the BOM, tag characters, …), line and paragraph separators, and
 * the Hangul fillers that render as blank space.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is what this is for
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/u;
/** Space separators other than the ASCII space: NBSP, the ideographic space U+3000, thin spaces, … */
const UNUSUAL_SPACE = /(?! )\p{Zs}/u;

/** One code point that is invisible or a control character (tab and newline excluded). */
export function isHiddenCharacter(c: string): boolean {
  return HIDDEN.test(c);
}

/** One code point that looks like a space but is not the ASCII space (bash does not split words on it). */
export function isUnusualSpace(c: string): boolean {
  return UNUSUAL_SPACE.test(c);
}

/** True when the text holds a hidden character anywhere (unusual spaces do not count). */
export function hasHiddenCharacters(text: string): boolean {
  return HIDDEN.test(text);
}

/** `U+202E` */
export function codePointLabel(c: string): string {
  return `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

export interface RevealedPart {
  text: string;
  /** The part stands for one hidden character or unusual space; `text` is its visible label (`⟨U+202E⟩`). */
  hidden: boolean;
}

/**
 * Splits text for display so that nothing in it is invisible: every hidden character and unusual space becomes a
 * part of its own whose text is a visible label. Tabs and newlines are kept as they are.
 */
export function revealHidden(text: string): RevealedPart[] {
  const parts: RevealedPart[] = [];
  let plain = "";
  for (const c of text) {
    if (isHiddenCharacter(c) || isUnusualSpace(c)) {
      if (plain !== "") parts.push({ text: plain, hidden: false });
      plain = "";
      parts.push({ text: `⟨${codePointLabel(c)}⟩`, hidden: true });
    } else {
      plain += c;
    }
  }
  if (plain !== "") parts.push({ text: plain, hidden: false });
  return parts;
}

/** `revealHidden` as one string (titles, notifications, plain-text places). */
export function revealHiddenText(text: string): string {
  return revealHidden(text)
    .map((p) => p.text)
    .join("");
}
