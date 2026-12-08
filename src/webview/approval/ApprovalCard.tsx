// One pending approval in the dock (design §8): what is asked (tool + target), why, the change itself, the exact
// rule that "allow for this session" adds, and the decisions with their keys. Presentational: the dock owns the
// state (selection, rule choice, feedback text, "apply to all") and handles the keys.

import type { ApprovalVM, SuggestedRuleVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { boundChord, createCompositionGuard, matchesChord, useFormat, useHostInfo } from "../platform";
import { DiffView, diffSummaryText } from "../tools";
import { Badge, Button, Codicon, cx, IconButton, Kbd, Menu, RevealedText, Spinner, TextInput } from "../ui";
import { commandParts, simpleCommandCount } from "./commandView";
import {
  allowRuleLabel,
  approvalKindIcon,
  approvalKindLabel,
  blankLinesLabel,
  commandCountLabel,
  isSeriousReason,
  matchLabel,
  reasonLabel,
  ruleScopeLabel,
  ruleScopeName,
  similarLabel,
} from "./labels";
import { ruleText } from "./rules";

/** UI state the dock keeps per approval while it is pending. */
export interface CardUi {
  ruleId?: string;
  similar: boolean;
  feedback: string;
  /**
   * Part of the command (or arguments) is still out of view in its scrolling box: allowing waits until the user
   * scrolled to its end or showed all of it (security audit, approval #10).
   */
  unseen?: boolean;
}

export const EMPTY_CARD_UI: CardUi = { similar: false, feedback: "" };

export interface ApprovalCardActions {
  allow(): void;
  allowRule(): void;
  deny(): void;
  denyAndStop(): void;
  denyWithFeedback(): void;
  openDiff(): void;
  step(step: 1 | -1): void;
  chooseRule(id: string): void;
  setSimilar(on: boolean): void;
  setFeedback(text: string): void;
  /** Esc in the feedback field: back to the card. */
  leaveFeedback(): void;
  /** The command box reports whether part of it is still out of view. */
  setUnseen(unseen: boolean): void;
}

export interface ApprovalCardProps {
  approval: ApprovalVM;
  /** 0-based position and number of pending approvals. */
  index: number;
  count: number;
  /** Pending approvals of the same kind, this one included. */
  similarCount: number;
  /** Rules that may be offered (workspace rules are left out in an untrusted workspace). */
  rules: readonly SuggestedRuleVM[];
  /** The rule `2` adds, or undefined when there is none. */
  rule: SuggestedRuleVM | undefined;
  ui: CardUi;
  /** A decision was sent and the host has not removed the approval yet. */
  busy: boolean;
  /** A new request arrived while focus stayed elsewhere: show where to press. */
  attention: boolean;
  cardRef: Ref<HTMLElement>;
  feedbackRef: Ref<HTMLInputElement>;
  actions: ApprovalCardActions;
}

/** `approval.openDiff` is offered for file changes. */
export function canOpenDiff(approval: ApprovalVM): boolean {
  return approval.diff !== undefined || approval.kind === "edit" || approval.kind === "write";
}

/** Where a path that goes through a symbolic link really leads. */
function RealPath({ path }: { path: string }) {
  return <span className="pia-muted pia-mono">{l10n.t("→ {0}", path)}</span>;
}

/** `+12 −3 · 2 hunks`, built from the diff in the user's language (the host's `summary` is numbers only). */
function Summary({ approval }: { approval: ApprovalVM }) {
  const format = useFormat();
  const text = approval.diff ? diffSummaryText(approval.diff, format) : approval.summary;
  return text ? <span className="pia-muted pia-approval__summary">{text}</span> : null;
}

function Target({ approval, id }: { approval: ApprovalVM; id: string }) {
  switch (approval.kind) {
    case "edit":
    case "write":
      return (
        <span id={id} className="pia-approval__target">
          <span className="pia-mono pia-approval__path">{approval.diff?.path ?? approval.title}</span>
          {approval.realPath && <RealPath path={approval.realPath} />}
          {approval.diff?.isNew && <Badge tone="info">{l10n.t("New file")}</Badge>}
          <Summary approval={approval} />
        </span>
      );
    case "bash":
      return (
        <span id={id} className="pia-approval__target pia-sr-only">
          <RevealedText text={approval.command ?? approval.title} />
        </span>
      );
    case "webFetch":
      return (
        <span id={id} className="pia-approval__target">
          <span className="pia-mono pia-approval__url">{approval.url ?? approval.title}</span>
        </span>
      );
    case "mcp":
      return (
        <span id={id} className="pia-approval__target">
          <span className="pia-mono">{approval.title}</span>
        </span>
      );
    case "tool":
      return (
        <span id={id} className="pia-approval__target">
          <span className="pia-mono">{approval.toolName}</span>
          {approval.title !== approval.toolName && <span className="pia-muted">{approval.title}</span>}
          {approval.realPath && <RealPath path={approval.realPath} />}
        </span>
      );
  }
}

/**
 * A scrolling box for text the user decides on (a command, tool arguments). When it overflows, a visible note says so
 * and allowing waits (`onUnseen`) until the user has scrolled to its end or chosen "Show all": text out of view is
 * never allowed silently.
 */
function SeenBox({
  className,
  onUnseen,
  children,
}: {
  className: string;
  onUnseen: (unseen: boolean) => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLPreElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [seenEnd, setSeenEnd] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const noteId = useId();

  const measure = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const over = el.scrollHeight - el.clientHeight > 2;
    setOverflows(over);
    if (!over || el.scrollTop + el.clientHeight >= el.scrollHeight - 2) setSeenEnd(true);
  }, []);

  useLayoutEffect(() => {
    measure();
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  const unseen = overflows && !seenEnd && !expanded;
  useEffect(() => onUnseen(unseen), [unseen, onUnseen]);

  return (
    <>
      <pre
        ref={box}
        className={cx(className, "pia-mono", expanded && "is-expanded")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable from the keyboard
        tabIndex={0}
        {...(unseen ? { "aria-describedby": noteId } : {})}
        onScroll={measure}
      >
        {children}
      </pre>
      {unseen && (
        <div className="pia-approval__unseen" id={noteId}>
          <Codicon name="arrow-down" />
          <span>{l10n.t("It continues below. Scroll to the end or show all of it before allowing.")}</span>
          <Button size="sm" variant="ghost" icon="unfold" onClick={() => setExpanded(true)}>
            {l10n.t("Show all")}
          </Button>
        </div>
      )}
    </>
  );
}

function Body({
  approval,
  onOpenDiff,
  onUnseen,
}: {
  approval: ApprovalVM;
  onOpenDiff: () => void;
  onUnseen: (unseen: boolean) => void;
}) {
  const format = useFormat();
  if (approval.kind === "bash") {
    const command = approval.command ?? approval.title;
    const commands = simpleCommandCount(command);
    return (
      <div className="pia-approval__command-box">
        <SeenBox className="pia-approval__command" onUnseen={onUnseen}>
          <span className="pia-approval__prompt" aria-hidden="true">
            ${" "}
          </span>
          {/* Invisible characters are shown as labels: the user approves exactly what runs (audit C-1). Runs of
              blank lines become one marker line, so they cannot push a later command out of view. */}
          {commandParts(command).map((part, index) =>
            part.t === "text" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one static string
              <RevealedText key={index} text={part.text} />
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one static string
              <span key={index}>
                {"\n"}
                <span className="pia-approval__blank">{blankLinesLabel(part.lines, format)}</span>
                {"\n"}
              </span>
            ),
          )}
        </SeenBox>
        <div className="pia-muted pia-approval__cwd">
          {commands > 1 && <span className="pia-approval__count">{commandCountLabel(commands, format)}</span>}
          {approval.cwd && <span>{l10n.t("in {0}", approval.cwd)}</span>}
        </div>
      </div>
    );
  }
  if (approval.diff) {
    return (
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable from the keyboard
      <div className="pia-approval__diff" tabIndex={0}>
        <DiffView diff={approval.diff} onOpen={onOpenDiff} />
      </div>
    );
  }
  if (approval.argsText) {
    return (
      <SeenBox className="pia-approval__args" onUnseen={onUnseen}>
        {approval.argsText}
      </SeenBox>
    );
  }
  return null;
}

function RulePicker({
  rules,
  rule,
  disabled,
  onChoose,
}: {
  rules: readonly SuggestedRuleVM[];
  rule: SuggestedRuleVM;
  disabled: boolean;
  onChoose: (id: string) => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger
        render={
          <IconButton
            icon="chevron-down"
            size="md"
            variant="ghost"
            label={l10n.t("Choose the rule to add")}
            disabled={disabled}
            className="pia-approval__rule-picker"
          />
        }
      />
      <Menu.Popup side="top" align="start">
        <Menu.Group>
          <Menu.GroupLabel>{l10n.t("Rule to add")}</Menu.GroupLabel>
          <Menu.RadioGroup value={rule.id} onValueChange={(value: string) => onChoose(value)}>
            {rules.map((candidate) => (
              <Menu.RadioItem
                key={candidate.id}
                value={candidate.id}
                closeOnClick
                label={ruleText(candidate)}
                description={
                  <>
                    {matchLabel(candidate.match)} · {ruleScopeName(candidate.scope)}
                  </>
                }
              >
                <span className="pia-mono">{ruleText(candidate)}</span>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Group>
      </Menu.Popup>
    </Menu.Root>
  );
}

export function ApprovalCard({
  approval,
  index,
  count,
  similarCount,
  rules,
  rule,
  ui,
  busy,
  attention,
  cardRef,
  feedbackRef,
  actions,
}: ApprovalCardProps) {
  const { platform } = useHostInfo();
  const guard = useMemo(() => createCompositionGuard(), []);
  const ids = { kind: useId(), target: useId(), keys: useId(), position: useId() };
  const stale = approval.stale === true;
  const unseen = ui.unseen === true;
  const diffable = canOpenDiff(approval);
  const feedback = ui.feedback.trim();

  return (
    <section
      ref={cardRef}
      className="pia-approval"
      data-kind={approval.kind}
      {...(stale ? { "data-stale": "" } : {})}
      {...(busy ? { "aria-busy": true } : {})}
      tabIndex={-1}
      aria-labelledby={`${ids.position} ${ids.kind} ${ids.target}`}
      aria-describedby={ids.keys}
    >
      <div className="pia-approval__head">
        <Codicon name={approvalKindIcon(approval.kind)} className="pia-approval__icon" />
        <span className="pia-approval__heading">
          <span id={ids.position} className="pia-sr-only">
            {count > 1 ? l10n.t("Approval {0} of {1}:", index + 1, count) : l10n.t("Approval needed:")}
          </span>
          <span id={ids.kind} className="pia-approval__kind">
            {approvalKindLabel(approval)}
          </span>
          <Target approval={approval} id={ids.target} />
        </span>
        {attention && (
          <Badge tone="warning" icon="bell" className="pia-approval__attention">
            {l10n.t("Waiting for you")}
            <Kbd chord={boundChord("approvalFocus", platform)} />
          </Badge>
        )}
        {count > 1 && (
          // biome-ignore lint/a11y/useSemanticElements: a group of pager buttons, not a form fieldset
          <span className="pia-approval__pager" role="group" aria-label={l10n.t("Pending approvals")}>
            <IconButton
              icon="chevron-left"
              label={l10n.t("Previous approval")}
              shortcut="k"
              onClick={() => actions.step(-1)}
            />
            <span className="pia-approval__position" aria-hidden="true">
              {index + 1}/{count}
            </span>
            <IconButton
              icon="chevron-right"
              label={l10n.t("Next approval")}
              shortcut="j"
              onClick={() => actions.step(1)}
            />
          </span>
        )}
      </div>

      {approval.parent && (
        <div className="pia-approval__parent pia-muted">
          <Codicon name="symbol-method" />
          <span>{l10n.t("Called by {0}: {1}", approval.parent.toolName, approval.parent.title)}</span>
        </div>
      )}

      {(approval.reasons.length > 0 || (approval.batch && approval.batch.count > 1)) && (
        <div className="pia-approval__reasons">
          {approval.reasons.map((reason) => (
            <Badge
              key={reason}
              tone={isSeriousReason(reason) ? "warning" : "outline"}
              {...(isSeriousReason(reason) ? { icon: "warning" } : {})}
            >
              {reasonLabel(reason)}
            </Badge>
          ))}
          {approval.batch && approval.batch.count > 1 && (
            <span className="pia-muted pia-approval__batch">
              {l10n.t("Call {0} of {1} in this message", approval.batch.index, approval.batch.count)}
            </span>
          )}
        </div>
      )}

      <Body approval={approval} onOpenDiff={actions.openDiff} onUnseen={actions.setUnseen} />

      {stale && (
        <div className="pia-approval__stale" role="status">
          <Spinner />
          <span>{l10n.t("The file changed, recomputing…")}</span>
        </div>
      )}

      <div className="pia-approval__actions">
        <Button variant="primary" icon="check" shortcut="1" disabled={busy || stale || unseen} onClick={actions.allow}>
          {l10n.t("Allow once")}
        </Button>
        {rule && (
          <span className="pia-approval__split">
            <Button icon="check-all" shortcut="2" disabled={busy || stale || unseen} onClick={actions.allowRule}>
              {allowRuleLabel(rule.scope)}
            </Button>
            {rules.length > 1 && <RulePicker rules={rules} rule={rule} disabled={busy} onChoose={actions.chooseRule} />}
          </span>
        )}
        <Button icon="close" shortcut="3" disabled={busy} onClick={actions.deny}>
          {l10n.t("Deny")}
        </Button>
        {diffable && (
          <Button variant="ghost" icon="diff" shortcut="d" onClick={actions.openDiff}>
            {approval.canEdit ? l10n.t("Review in diff editor") : l10n.t("Open diff")}
          </Button>
        )}
        <Button variant="ghost" icon="debug-stop" shortcut="shift+3" disabled={busy} onClick={actions.denyAndStop}>
          {l10n.t("Deny and stop")}
        </Button>
      </div>

      {rule && (
        <div className="pia-approval__rule">
          <span className="pia-muted">{ruleScopeLabel(rule.scope)}</span>{" "}
          <code className="pia-approval__rule-text">{ruleText(rule)}</code>{" "}
          <span className="pia-muted">({matchLabel(rule.match)})</span>
          {approval.kind === "bash" && (
            <span className="pia-muted pia-approval__rule-note">
              {rule.match === "prefix" &&
                `${l10n.t("It also covers this command with any other arguments and options.")} `}
              {l10n.t("Command rules are a convenience, not a security boundary.")}
            </span>
          )}
        </div>
      )}

      {similarCount > 1 && (
        <label className="pia-approval__similar">
          <input
            type="checkbox"
            checked={ui.similar}
            disabled={busy}
            onChange={(event) => actions.setSimilar(event.currentTarget.checked)}
          />
          <span>{similarLabel(approval.kind, similarCount)}</span>
          <Kbd chord="a" />
        </label>
      )}

      <div className="pia-approval__feedback">
        <TextInput
          ref={feedbackRef}
          value={ui.feedback}
          disabled={busy}
          placeholder={l10n.t("Reason or instruction for Pi (Tab)…")}
          aria-label={l10n.t("Feedback for Pi when denying")}
          onChange={(event) => actions.setFeedback(event.currentTarget.value)}
          onCompositionStart={guard.onCompositionStart}
          onCompositionEnd={guard.onCompositionEnd}
          onKeyDown={(event) => {
            if (guard.isComposing(event)) {
              // The IME owns this key. An Enter right after compositionend must not deny.
              if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
              return;
            }
            if (matchesChord(event, "enter", platform)) {
              event.preventDefault();
              if (feedback !== "") actions.denyWithFeedback();
            } else if (matchesChord(event, "escape", platform)) {
              event.preventDefault();
              actions.leaveFeedback();
            }
          }}
        />
        <Button size="sm" disabled={busy || feedback === ""} onClick={actions.denyWithFeedback}>
          {l10n.t("Deny with feedback")}
        </Button>
      </div>

      <span id={ids.keys} className="pia-sr-only">
        {l10n.t(
          "Press 1 or Enter to allow once, 2 to allow with the rule, 3 or Escape to deny, Shift+3 to deny and stop, Tab to type feedback, D to open the diff, J and K to switch approvals.",
        )}
      </span>
    </section>
  );
}
