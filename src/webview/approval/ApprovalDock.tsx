// The approval dock (design §8, §11), pinned above the composer: the retry banner, the selected pending approval
// with a `1/3` pager, the plan card and extension dialogs. Returns null when there is nothing to show.
//
// Focus rules: when a new request arrives, focus moves into the dock only if the webview has focus and the draft is
// empty (and no other field holds text). Otherwise the card shows a "waiting for you" badge with the focus-approval
// keybinding (Alt+A, ⌃⌘A on macOS) and typing focus stays where it is; that keybinding (the host's `focusApproval` UI
// action) moves focus later. After a decision made from the dock, focus goes to the next request, or back to the
// composer (`focusInput`) when none is left.
//
// Keys: see ./keys.ts. They decide only while focus is on the approval card or one of its controls. Anywhere else (the
// transcript, another button, the empty composer, nothing focused) a decision key (1, 2, 3, Shift+3, or Esc in the
// empty composer) decides nothing: the dock shows the badge and says how to get to it. Text fields never trigger them
// (typing "1" or "d" must not decide anything).
//
// This file also keeps the export names lane 4's shell imports: ApprovalDock, ModePicker, Widgets, StatusStrip.

import type { ApprovalDecision, Intent } from "@shared/protocol/intents";
import type { ApprovalVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  boundChord,
  chordLabels,
  isTextEntryTarget,
  matchesChord,
  useAnnounce,
  useChat,
  useGlobalKeydown,
  useHostInfo,
  useLocalActions,
  useLocalUi,
  usePlatform,
  useRequest,
  useSend,
  useSnapshot,
  useUiAction,
} from "../platform";
import { ApprovalCard, type ApprovalCardActions, type CardUi, canOpenDiff, EMPTY_CARD_UI } from "./ApprovalCard";
import { ExtDialogCard } from "./ExtDialogCard";
import { type DockFocus, type DockKeyAction, dockKeyAction, isDecisionKey, isInPopup } from "./keys";
import { approvalKindLabel } from "./labels";
import { PlanCard } from "./PlanCard";
import { RetryBanner } from "./RetryBanner";
import { chosenRule, currentApproval, offeredRules, similarApprovals, stepIndex } from "./rules";
import "./approval.css";

export { ModePicker } from "./ModePicker";
export { StatusStrip, Widgets } from "./Widgets";

const NO_IDS: ReadonlySet<string> = new Set();

function hasText(element: Element | null): boolean {
  return (
    (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
    isTextEntryTarget(element) &&
    element.value !== ""
  );
}

function isNowhere(element: Element | null): boolean {
  return element === null || element === document.body || element === document.documentElement;
}

/** The composer's empty editor (lane 7's `.pia-composer`, or a root marked `data-pia-composer`). */
function isEmptyComposerField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLTextAreaElement &&
    target.value === "" &&
    target.closest(".pia-composer, [data-pia-composer]") !== null &&
    target.closest(".pia-dock") === null
  );
}

/** Region above the composer: retry banner, approvals, plan card, extension dialogs. Returns null when empty. */
export function ApprovalDock(): ReactNode {
  const platform = usePlatform();
  const send = useSend();
  const request = useRequest();
  const announce = useAnnounce();
  const { platform: os } = useHostInfo();
  const { setDockSelection } = useLocalActions();

  const approvals = useSnapshot((s) => s.approvals);
  const dialogs = useSnapshot((s) => s.dialogs);
  const plan = useSnapshot((s) => s.plan);
  const modes = useSnapshot((s) => s.modes);
  const trusted = useSnapshot((s) => s.trust.workspace);
  const retry = useSnapshot((s) => (s.run.phase === "retryWait" ? s.run.retry : undefined));
  const selection = useLocalUi((l) => l.dockSelection);
  const live = useChat((s) => s.status === "live");

  const [cardUi, setCardUi] = useState<Readonly<Record<string, CardUi>>>({});
  const [resolving, setResolving] = useState<ReadonlySet<string>>(NO_IDS);
  const [attention, setAttention] = useState(false);

  const dockRef = useRef<HTMLElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const feedbackRef = useRef<HTMLInputElement>(null);
  const lastIndex = useRef(0);
  /** Set by a decision or a pager move made from the dock: put focus on whatever comes next. */
  const wantFocus = useRef(false);
  /** Request ids already seen; null until the first snapshot (whose requests are a baseline, not news). */
  const seen = useRef<Set<string> | null>(null);

  const picked = currentApproval(approvals, selection, lastIndex.current);
  const current = picked?.approval ?? null;
  const index = picked?.index ?? 0;
  const similar = current ? similarApprovals(approvals, current) : [];
  const rules = current ? offeredRules(current.suggestedRules, trusted) : [];
  const ui = (current && cardUi[current.id]) || EMPTY_CARD_UI;
  const rule = chosenRule(rules, ui.ruleId);
  const busy = current !== null && resolving.has(current.id);

  useLayoutEffect(() => {
    lastIndex.current = index;
  });

  // Forget local state of requests that are gone.
  useEffect(() => {
    const ids = new Set(approvals.map((approval) => approval.id));
    setResolving((prev) => {
      const kept = [...prev].filter((id) => ids.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
    setCardUi((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => ids.has(id))) return prev;
      return Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id)));
    });
    if (approvals.length === 0 && dialogs.length === 0) setAttention(false);
  }, [approvals, dialogs.length]);

  const draftEmpty = useCallback(() => platform.store.getState().local.draft.text === "", [platform]);

  /** Focuses the most relevant thing in the dock. Returns false when there is nothing to focus. */
  const focusDock = useCallback((): boolean => {
    const card = cardRef.current;
    if (card) {
      card.focus();
      return true;
    }
    const target = dockRef.current?.querySelector<HTMLElement>("[data-dock-focus]:not(:disabled)");
    if (target) {
      target.focus();
      return true;
    }
    return false;
  }, []);

  // New requests: announce them, and take focus when that does not interrupt typing.
  useEffect(() => {
    if (!live) return;
    const ids = [...approvals.map((a) => `a:${a.id}`), ...dialogs.map((d) => `d:${d.id}`)];
    if (seen.current === null) {
      seen.current = new Set(ids);
      return;
    }
    const previous = seen.current;
    seen.current = new Set(ids);
    const fresh = ids.filter((id) => !previous.has(id));
    if (fresh.length === 0) return;

    const freshApprovals = approvals.filter((a) => !previous.has(`a:${a.id}`));
    const first = freshApprovals[0];
    const dialog = dialogs.find((d) => !previous.has(`d:${d.id}`) && d.expired !== true);
    if (first) {
      const message =
        freshApprovals.length === 1
          ? l10n.t("Approval needed: {0} {1}", approvalKindLabel(first), first.title)
          : l10n.t("{0} approvals needed", approvals.length);
      // After the shell's generic announcement of the same event, so this more specific one is what is read.
      queueMicrotask(() => announce(message, "assertive"));
    } else if (dialog) {
      // The countdown itself is not read out (it ticks every second): say once what is asked and by when.
      const seconds = dialog.deadline === undefined ? null : Math.ceil((dialog.deadline - dialog.ts) / 1000);
      const message =
        seconds === null
          ? l10n.t("A Pi extension asks: {0}", dialog.title)
          : l10n.t("A Pi extension asks (without an answer, Pi uses its default in {0} s): {1}", seconds, dialog.title);
      queueMicrotask(() => announce(message, "assertive"));
    }

    const active = document.activeElement;
    if (dockRef.current?.contains(active)) return;
    if (document.hasFocus() && draftEmpty() && !hasText(active) && focusDock()) return;
    setAttention(true);
  }, [live, approvals, dialogs, announce, draftEmpty, focusDock]);

  // After a decision (or a pager move) made from the dock, focus what comes next.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run whenever what the dock shows changes
  useLayoutEffect(() => {
    if (!wantFocus.current) return;
    if (current && resolving.has(current.id)) return; // still waiting for the host
    wantFocus.current = false;
    if (!document.hasFocus()) return;
    const active = document.activeElement;
    const inDock = dockRef.current?.contains(active) === true;
    if (!inDock && !isNowhere(active) && !(draftEmpty() && !isTextEntryTarget(active))) return;
    if (!focusDock()) platform.uiActions.emit({ t: "focusInput" });
  }, [current?.id, resolving, approvals.length, dialogs.length, plan]);

  // The retry countdown is not a live region; say once that a retry is coming.
  const retryKey = retry ? `${retry.attempt}:${retry.until}` : null;
  useEffect(() => {
    if (retryKey !== null) announce(l10n.t("The model request failed. Pi will retry automatically."));
  }, [retryKey, announce]);

  useUiAction("focusApproval", () => {
    if (focusDock()) setAttention(false);
  });

  // --- actions --------------------------------------------------------------------------------

  const patchUi = (id: string, patch: Partial<CardUi>) =>
    setCardUi((prev) => ({ ...prev, [id]: { ...(prev[id] ?? EMPTY_CARD_UI), ...patch } }));

  /** Idempotent, so the command box can report on every render without a render loop. */
  const currentId = current?.id;
  const setUnseen = useCallback(
    (unseen: boolean) => {
      if (currentId === undefined) return;
      setCardUi((prev) =>
        (prev[currentId]?.unseen ?? false) === unseen
          ? prev
          : { ...prev, [currentId]: { ...(prev[currentId] ?? EMPTY_CARD_UI), unseen } },
      );
    },
    [currentId],
  );

  const resolve = (approval: ApprovalVM, decision: ApprovalDecision, extra: { ruleId?: string; feedback?: string }) => {
    if (resolving.has(approval.id)) return;
    // Never allow what is stale, or what the user could not see yet (part of the command out of view).
    if ((decision === "allow" || decision === "allowRule") && (approval.stale || cardUi[approval.id]?.unseen)) return;
    const all = (cardUi[approval.id]?.similar ?? false) && similar.length > 1;
    const ids = all ? similar.map((a) => a.id) : [approval.id];
    const intent: Intent = {
      kind: "approval.resolve",
      id: approval.id,
      decision,
      ...(extra.ruleId ? { ruleId: extra.ruleId } : {}),
      ...(extra.feedback ? { feedback: extra.feedback } : {}),
      // The ids the user saw: approvals that arrive later are not covered by "apply to all".
      ...(all ? { similar: true, similarIds: ids } : {}),
    };
    wantFocus.current = true;
    setResolving((prev) => new Set([...prev, ...ids]));
    request(intent).catch(() => {
      wantFocus.current = false;
      setResolving((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
    });
  };

  const step = (by: 1 | -1) => {
    if (approvals.length < 2) return;
    const next = approvals[stepIndex(index, by, approvals.length)];
    if (!next) return;
    wantFocus.current = true;
    setDockSelection(next.id);
    // The transcript brings the call's card into view (lane 5 handles `scrollToRow`).
    if (next.rowId) platform.uiActions.emit({ t: "scrollToRow", rowId: next.rowId });
  };

  const feedbackText = ui.feedback.trim();
  const withFeedback = feedbackText === "" ? {} : { feedback: feedbackText };

  const actions: ApprovalCardActions | null = current && {
    allow: () => resolve(current, "allow", {}),
    allowRule: () => {
      if (rule) resolve(current, "allowRule", { ruleId: rule.id });
    },
    deny: () => resolve(current, "deny", withFeedback),
    denyAndStop: () => resolve(current, "denyAndStop", withFeedback),
    denyWithFeedback: () => {
      if (feedbackText !== "") resolve(current, "deny", withFeedback);
    },
    openDiff: () => {
      if (canOpenDiff(current)) send({ kind: "approval.openDiff", id: current.id });
    },
    step,
    chooseRule: (id) => patchUi(current.id, { ruleId: id }),
    setSimilar: (on) => patchUi(current.id, { similar: on }),
    setFeedback: (text) => patchUi(current.id, { feedback: text }),
    leaveFeedback: () => cardRef.current?.focus(),
    setUnseen,
  };

  const run = (action: DockKeyAction) => {
    if (!actions || !current) return;
    switch (action) {
      case "allow":
        return actions.allow();
      case "allowRule":
        return actions.allowRule();
      case "deny":
        return actions.deny();
      case "denyAndStop":
        return actions.denyAndStop();
      case "feedback":
        return feedbackRef.current?.focus();
      case "openDiff":
        return actions.openDiff();
      case "next":
        return step(1);
      case "previous":
        return step(-1);
      case "toggleSimilar":
        if (similar.length > 1) actions.setSimilar(!ui.similar);
        return;
    }
  };

  /** A decision key pressed away from the card: decide nothing, show where the card is and how to get there. */
  const pointAtDock = () => {
    setAttention(true);
    const chord = chordLabels(boundChord("approvalFocus", os), os).join(os === "mac" ? "" : "+");
    announce(l10n.t("An approval is waiting. Press {0} to go to it.", chord));
  };

  useGlobalKeydown((event) => {
    if (event.defaultPrevented || !current) return;
    const target = event.target;
    if (isInPopup(target)) return;
    const card = cardRef.current;
    let focus: DockFocus;
    if (card && target === card) focus = "card";
    else if (card && target instanceof Node && card.contains(target)) {
      if (isTextEntryTarget(target)) return; // the feedback field owns its keys
      focus = "control";
    } else {
      if (target instanceof Node && dockRef.current?.contains(target)) return; // a dialog or the plan card
      // Only this chat's own page (the harness gallery mounts several chats in one document).
      const root = dockRef.current?.closest(".pia-root");
      if (root && target instanceof Node && target !== document.body && !root.contains(target)) return;
      const escapeInComposer = matchesChord(event, "escape", os) && isEmptyComposerField(target) && draftEmpty();
      if (escapeInComposer || (!isTextEntryTarget(target) && isDecisionKey(event, os))) pointAtDock();
      return;
    }
    const action = dockKeyAction(event, focus, os);
    if (!action) return;
    event.preventDefault();
    run(action);
  }, current !== null);

  // --- render ---------------------------------------------------------------------------------

  if (!current && !plan && dialogs.length === 0 && !retry) return null;

  return (
    <section
      ref={dockRef}
      className="pia-dock"
      aria-label={l10n.t("Requests waiting for you")}
      {...(attention ? { "data-attention": "" } : {})}
      onFocus={() => setAttention(false)}
    >
      {retry && <RetryBanner key={`${retry.attempt}:${retry.until}`} retry={retry} />}
      {current && actions && (
        <ApprovalCard
          key={current.id}
          approval={current}
          index={index}
          count={approvals.length}
          similarCount={similar.length}
          rules={rules}
          rule={rule}
          ui={ui}
          busy={busy}
          attention={attention}
          cardRef={cardRef}
          feedbackRef={feedbackRef}
          actions={actions}
        />
      )}
      {plan && <PlanCard plan={plan} modes={modes} workspaceTrusted={trusted} />}
      {dialogs.map((dialog) => (
        <ExtDialogCard key={dialog.id} dialog={dialog} />
      ))}
    </section>
  );
}
