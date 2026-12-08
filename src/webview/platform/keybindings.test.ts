import { describe, expect, it } from "vitest";
import { type BoundCommand, boundChord } from "./keybindings";

interface Keybinding {
  command: string;
  key: string;
  mac?: string;
  when?: string;
}

const manifests = import.meta.glob<{ contributes?: { keybindings?: Keybinding[] } }>(
  ["../../../contrib/*.json", "!../../../contrib/*.nls*.json"],
  { eager: true, import: "default" },
);
const keybindings = Object.values(manifests).flatMap((manifest) => manifest.contributes?.keybindings ?? []);

/** A VS Code key (`ctrl+cmd+a`) in the notation of ./keys (`mod+ctrl+a`; `mod` is Cmd on macOS, Ctrl elsewhere). */
function asChord(key: string, mac: boolean): string {
  const parts = key.split("+");
  const has = (name: string) => parts.includes(name);
  const out: string[] = [];
  if (mac ? has("cmd") : has("ctrl")) out.push("mod");
  if (mac && has("ctrl")) out.push("ctrl");
  if (has("alt")) out.push("alt");
  if (has("shift")) out.push("shift");
  out.push(parts.at(-1) ?? "");
  return out.join("+");
}

const COMMANDS: Record<BoundCommand, string> = {
  approvalFocus: "piAtelier.approval.focus",
  cycleThinkingLevel: "piAtelier.cycleThinkingLevel",
};

describe("keybinding hints", () => {
  it("match the manifest on every platform", () => {
    expect(Object.keys(manifests).length).toBeGreaterThan(5);
    for (const [name, command] of Object.entries(COMMANDS) as [BoundCommand, string][]) {
      const binding = keybindings.find((candidate) => candidate.command === command);
      expect(binding, command).toBeDefined();
      if (!binding) continue;
      expect(boundChord(name, "windows")).toBe(asChord(binding.key, false));
      expect(boundChord(name, "linux")).toBe(asChord(binding.key, false));
      expect(boundChord(name, "mac")).toBe(asChord(binding.mac ?? binding.key, true));
    }
  });

  it("never take Option+letter on macOS, which types text on many layouts (@ on German, ł and ą on Polish)", () => {
    const typing = keybindings.filter((binding) => {
      const parts = (binding.mac ?? binding.key).split("+");
      return parts.includes("alt") && !parts.includes("cmd") && !parts.includes("ctrl");
    });
    expect(typing.map((binding) => `${binding.command}: ${binding.mac ?? binding.key}`)).toEqual([]);
  });
});
