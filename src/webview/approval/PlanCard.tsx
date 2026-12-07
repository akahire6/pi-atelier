// The plan card (design §8.2): the plan-mode run's final answer, with a reply field and execute / keep planning
// actions (`plan.resolve`). The reply is typed in the card itself, so the composer stays free.
//
// When the answer asks the user something (asksUser), the card says so, puts the reply field first and makes
// sending the answer the main action; the plan-mode run's questions must not look like a plan waiting to run.
// Execute stays available: such an answer often holds a draft plan too.

import type { PermissionMode } from "@shared/protocol/common";
import type { PlanAction } from "@shared/protocol/intents";
import type { PlanVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { type ReactNode, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../markdown";
import {
  createCompositionGuard,
  isTextEntryTarget,
  matchesChord,
  useHostInfo,
  usePlatform,
  useRequest,
} from "../platform";
import { Button, Codicon, TextArea } from "../ui";
import { asksUser } from "./planText";

export interface PlanCardProps {
  plan: PlanVM;
  modes: readonly PermissionMode[];
  workspaceTrusted: boolean;
}

export function PlanCard({ plan, modes, workspaceTrusted }: PlanCardProps) {
  const request = useRequest();
  const platform = usePlatform();
  const { platform: os } = useHostInfo();
  const guard = useMemo(() => createCompositionGuard(), []);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const asks = useMemo(() => asksUser(plan.markdown), [plan.markdown]);

  // A question waits for an answer: put the cursor in the reply field, unless the user is typing somewhere else.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per plan
  useLayoutEffect(() => {
    if (!asks || !document.hasFocus()) return;
    const active = document.activeElement;
    const nowhere = active === null || active === document.body || active === document.documentElement;
    const emptyField =
      (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
      isTextEntryTarget(active) &&
      active.value === "";
    if (nowhere || (emptyField && platform.store.getState().local.draft.text === "")) {
      field.current?.focus();
    }
  }, [plan.rowId]);

  const resolve = (action: PlanAction, text?: string) => {
    if (busy) return;
    setBusy(true);
    request({ kind: "plan.resolve", action, ...(text ? { feedback: text } : {}) }).catch(() => setBusy(false));
  };

  const acceptEdits = modes.includes("acceptEdits");
  const unavailable = workspaceTrusted
    ? l10n.t("Not available right now")
    : l10n.t("Not available in an untrusted workspace");
  const text = reply.trim();
  const send = () => {
    if (text !== "") resolve("revise", text);
  };

  const replyField: ReactNode = (
    <div className="pia-plan__reply">
      <TextArea
        ref={field}
        rows={asks ? 3 : 2}
        value={reply}
        disabled={busy}
        placeholder={asks ? l10n.t("Answer here. Pi stays in plan mode.") : l10n.t("What should change in the plan?")}
        aria-label={asks ? l10n.t("Your answer to Pi") : l10n.t("Revision request for the plan")}
        {...(asks ? { "data-dock-focus": "" } : {})}
        onChange={(event) => setReply(event.currentTarget.value)}
        onCompositionStart={guard.onCompositionStart}
        onCompositionEnd={guard.onCompositionEnd}
        onKeyDown={(event) => {
          if (guard.isComposing(event)) {
            if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
            return;
          }
          if (matchesChord(event, "enter", os)) {
            event.preventDefault();
            send();
          }
        }}
      />
      <div className="pia-plan__reply-actions">
        <span className="pia-muted">{l10n.t("Enter sends, Shift+Enter adds a line.")}</span>
        <Button
          size="sm"
          variant={asks ? "primary" : "secondary"}
          icon="send"
          disabled={busy || text === ""}
          onClick={send}
        >
          {asks ? l10n.t("Send answer") : l10n.t("Send revision")}
        </Button>
      </div>
    </div>
  );

  const actions: ReactNode = (
    <div className="pia-plan__actions">
      <Button variant={asks ? "secondary" : "primary"} icon="play" disabled={busy} onClick={() => resolve("execute")}>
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
      <Button variant="ghost" icon="close" disabled={busy} onClick={() => resolve("keepPlanning")}>
        {l10n.t("Keep planning")}
      </Button>
    </div>
  );

  return (
    <section className="pia-plan" aria-labelledby={titleId} {...(asks ? { "data-asks": "" } : {})}>
      <div className="pia-plan__head">
        <Codicon name={asks ? "question" : "checklist"} />
        <h2 id={titleId} className="pia-plan__title">
          {asks ? l10n.t("Pi is asking you") : l10n.t("Plan ready")}
        </h2>
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable from the keyboard */}
      <div className="pia-plan__body" tabIndex={0} {...(asks ? {} : { "data-dock-focus": "" })}>
        <Markdown text={plan.markdown} />
      </div>
      {asks ? replyField : actions}
      {asks ? actions : replyField}
    </section>
  );
}
