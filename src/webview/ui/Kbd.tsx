import type { Platform as HostPlatform } from "@shared/protocol/messages";
import { type Chord, chordLabels } from "../platform/keys";
import { useMaybePlatform } from "../platform/react";
import { cx } from "./cx";
import "./misc.css";

export interface KbdProps {
  /** A chord such as `"mod+enter"`, `"shift+3"`, `"escape"` (see platform/keys). */
  chord: Chord;
  /** Defaults to the webview's platform. */
  platform?: HostPlatform;
  className?: string;
}

/** Renders a keyboard shortcut the way the platform writes it: ⌘↩ on macOS, Ctrl+Enter elsewhere. */
export function Kbd({ chord, platform, className }: KbdProps) {
  const current = useMaybePlatform();
  const os = platform ?? current?.store.getState().host.platform ?? "mac";
  const labels = chordLabels(chord, os);
  return (
    <span className={cx("pia-kbd", className)}>
      {labels.map((label, index) => (
        // Labels can repeat ("shift+shift" is not a chord, but keys are positional anyway).
        // biome-ignore lint/suspicious/noArrayIndexKey: the chord is static, positions are the identity
        <kbd key={index}>{label}</kbd>
      ))}
    </span>
  );
}
