// PLACEHOLDER (lane 4). Lane 7 replaces this file; keep the export names and props. See src/webview/README.md.
import type { ReactNode } from "react";
import { useLocalUi } from "../platform";

export interface ComposerProps {
  /** False while sending is impossible (not connected, blocking onboarding, switching session). Typing stays allowed. */
  canSend: boolean;
  /** Lane 8's `<ModePicker/>`, to place at the start of the controls row under the editor. */
  modePicker: ReactNode;
}

/** Region: queue strip, attachment tray, editor, and the controls row (mode / model / thinking pickers, send / stop). */
export function Composer({ modePicker }: ComposerProps) {
  const draft = useLocalUi((l) => l.draft.text);
  return (
    <div
      data-placeholder="composer"
      className="pia-mono"
      style={{ border: "1px dashed var(--pia-border)", padding: 8, minHeight: 48 }}
    >
      {draft}
      {modePicker}
    </div>
  );
}

/** Footer slot: the context meter (design §10). */
export function ContextMeter(): ReactNode {
  return null;
}
