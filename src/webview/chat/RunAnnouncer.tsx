// Coarse screen-reader announcements for run progress (design §14). Streaming text is never announced.

import type { RunPhase } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useEffect, useRef } from "react";
import { useAnnounce, useChat, useSnapshot } from "../platform";

export function RunAnnouncer() {
  const announce = useAnnounce();
  const live = useChat((s) => s.status === "live");
  const phase = useSnapshot((s) => s.run.phase);
  const approvals = useSnapshot((s) => s.approvals.length);
  const dialogs = useSnapshot((s) => s.dialogs.length);
  const previous = useRef<{ phase: RunPhase; approvals: number; dialogs: number } | null>(null);

  useEffect(() => {
    if (!live) return;
    const prev = previous.current;
    previous.current = { phase, approvals, dialogs };
    // The first snapshot sets the baseline; only changes after it are announced.
    if (!prev) return;
    if (approvals > prev.approvals) {
      announce(approvals === 1 ? l10n.t("Approval needed") : l10n.t("{0} approvals needed", approvals), "assertive");
    }
    if (dialogs > prev.dialogs) announce(l10n.t("A Pi extension is asking a question"), "assertive");
    if (phase === prev.phase) return;
    if (prev.phase === "idle") announce(l10n.t("Pi started working"));
    else if (phase === "idle") announce(l10n.t("Pi finished"));
    else if (phase === "tool") announce(l10n.t("Running a tool"));
    else if (phase === "compacting") announce(l10n.t("Compacting the context"));
  }, [live, phase, approvals, dialogs, announce]);

  return null;
}
