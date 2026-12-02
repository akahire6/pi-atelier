// PLACEHOLDER (lane 4). Lane 8 replaces this file; keep the export names and props. See src/webview/README.md.

import type { WidgetVM } from "@shared/protocol/viewmodel";
import type { ReactNode } from "react";
import { useSnapshot } from "../platform";

/** Region above the composer: retry banner, approvals, plan card, extension dialogs. Returns null when empty. */
export function ApprovalDock() {
  const count = useSnapshot((s) => s.approvals.length + s.dialogs.length + (s.plan ? 1 : 0));
  if (count === 0) return null;
  return (
    <div data-placeholder="dock" className="pia-mono" style={{ border: "1px dashed var(--pia-warning)", padding: 8 }}>
      {count}
    </div>
  );
}

/** Rendered by the composer (via the `modePicker` prop) at the start of its controls row. */
export function ModePicker(): ReactNode {
  return null;
}

/** Extension widgets for one placement; mounted above and below the composer. */
export function Widgets(_props: { placement: WidgetVM["placement"] }): ReactNode {
  return null;
}

/** Footer slot: extension status chips (`ext.statuses`). */
export function StatusStrip(): ReactNode {
  return null;
}
