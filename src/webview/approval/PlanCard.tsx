// The plan card (design §8.2): the plan-mode run's final answer, offered as a plan with execute / revise / keep
// planning actions (`plan.resolve`). The revision text is typed in the card itself, so the composer stays free.

import type { PermissionMode } from "@shared/protocol/common";
import type { PlanAction } from "@shared/protocol/intents";
import type { PlanVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../markdown";
import { createCompositionGuard, matchesChord, useHostInfo, useRequest } from "../platform";
import { Button, Codicon, TextArea } from "../ui";

export interface PlanCardProps {
  plan: PlanVM;
  modes: readonly PermissionMode[];
  workspaceTrusted: boolean;
}

export function PlanCard({ plan, modes, workspaceTrusted }: PlanCardProps) {
  const request = useRequest();
  const { platform } = useHostInfo();
  const guard = useMemo(() => createCompositionGuard(), []);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const reviseButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (revising) field.current?.focus();
  }, [revising]);

  const resolve = (action: PlanAction, text?: string) => {
    if (busy) return;
    setBusy(true);
    request({ kind: "plan.resolve", action, ...(text ? { feedback: text } : {}) }).catch(() => setBusy(false));
  };

  const acceptEdits = modes.includes("acceptEdits");
  const unavailable = workspaceTrusted
    ? l10n.t("Not available right now")
    : l10n.t("Not available in an untrusted workspace");
  const text = feedback.trim();

  return (
    <section className="pia-plan" aria-labelledby={titleId}>
      <div className="pia-plan__head">
        <Codicon name="checklist" />
        <h2 id={titleId} className="pia-plan__title">
          {l10n.t("Plan ready")}
        </h2>
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable from the keyboard */}
      <div className="pia-plan__body" tabIndex={0} data-dock-focus="">
        <Markdown text={plan.markdown} />
      </div>
      <div className="pia-plan__actions">
        <Button variant="primary" icon="play" disabled={busy} onClick={() => resolve("execute")}>
          {l10n.t("Execute (Ask)")}
        </Button>
        <Button
          icon="play"
          disabled={busy || !acceptEdits}
          title={acceptEdits ? undefined : unavailable}
          onClick={() => resolve("executeAcceptEdits")}
        >
          {l10n.t("Execute (Auto-edit)")}
        </Button>
        <Button
          ref={reviseButton}
          variant="ghost"
          icon="comment"
          disabled={busy}
          aria-expanded={revising}
          onClick={() => setRevising(!revising)}
        >
          {l10n.t("Revise…")}
        </Button>
        <Button variant="ghost" icon="close" disabled={busy} onClick={() => resolve("keepPlanning")}>
          {l10n.t("Keep planning")}
        </Button>
      </div>
      {revising && (
        <div className="pia-plan__revise">
          <TextArea
            ref={field}
            rows={3}
            value={feedback}
            disabled={busy}
            placeholder={l10n.t("What should change in the plan?")}
            aria-label={l10n.t("Revision request for the plan")}
            onChange={(event) => setFeedback(event.currentTarget.value)}
            onCompositionStart={guard.onCompositionStart}
            onCompositionEnd={guard.onCompositionEnd}
            onKeyDown={(event) => {
              if (guard.isComposing(event)) {
                if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
                return;
              }
              if (matchesChord(event, "enter", platform)) {
                event.preventDefault();
                if (text !== "") resolve("revise", text);
              } else if (matchesChord(event, "escape", platform)) {
                event.preventDefault();
                setRevising(false);
                reviseButton.current?.focus();
              }
            }}
          />
          <div className="pia-plan__revise-actions">
            <span className="pia-muted">{l10n.t("Enter sends, Shift+Enter adds a line.")}</span>
            <Button size="sm" variant="primary" disabled={busy || text === ""} onClick={() => resolve("revise", text)}>
              {l10n.t("Send revision")}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
