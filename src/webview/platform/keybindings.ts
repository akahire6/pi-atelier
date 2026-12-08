// The default chords of the extension's own VS Code keybindings (contrib/chat.json), for the hints the page shows
// ("Waiting for you ⌃⌘A"). VS Code runs these commands; the page never handles the chords itself (design §17).
//
// macOS has its own chords: VS Code dispatches by key code, so an Option+letter binding takes the key away from
// text on layouts that type with it (Option+L is "@" on a German Mac, Option+L / Option+A are "ł" / "ą" on Polish
// Pro). Control+Command types nothing and is free in VS Code's own macOS defaults. keybindings.test.ts keeps this
// table and the manifest in step.

import type { Platform as HostPlatform } from "@shared/protocol/messages";
import type { Chord } from "./keys";

export type BoundCommand = "approvalFocus" | "cycleThinkingLevel";

const CHORDS: Record<BoundCommand, { mac: Chord; other: Chord }> = {
  approvalFocus: { mac: "mod+ctrl+a", other: "alt+a" },
  cycleThinkingLevel: { mac: "mod+ctrl+t", other: "alt+t" },
};

/** The default chord of one of the extension's keybindings on `platform`, in the notation of ./keys. */
export function boundChord(command: BoundCommand, platform: HostPlatform): Chord {
  const chords = CHORDS[command];
  return platform === "mac" ? chords.mac : chords.other;
}
