// ToolCard: one tool call in the transcript (design §7.3). Lane 6's public component.
//
// ─── Prop contract (stable; lane 5 renders this inside assistant rows) ────────────────────────────────────────────
//
//   import { ToolCard } from "../tools";
//   <ToolCard call={block.call} rowId={row.id} density={density} />
//
//   call     ToolCallVM  the tool call from `ToolBlockVM.call`, passed as is (the card is memoized on identity;
//                        `applyDelta` keeps untouched calls identical)
//   rowId    RowId       the assistant row that holds the block
//   density  Density     `useConfig((c) => c.density)`
//
// For the `focus` density render runs of tool blocks through `<ToolGroup items={[{ call, rowId }, …]} groupKey
// density/>` (./ToolGroup), which folds them into "N tool calls · ≈X tok" and keeps edits, errors and approvals
// visible. `ToolCard` alone never hides a call.
//
// ─── What the card does ──────────────────────────────────────────────────────────────────────────────────────────
//
// Header: kind icon, title, meta, phase (arguments streaming, queued, waiting for approval, running with elapsed time,
// done, failed, denied, stopped), `≈N tok`, duration, badges (external content, limit reached, trimmed, edited by
// you). Body: three views — display (a card body chosen by ./registry), raw arguments and raw result — so every
// argument and result stays one click away. Open / closed follows the density (./density) until the user toggles
// it (`useExpanded`, persisted). The card scrolls into view when its approval is selected in the dock.

import { revealHiddenText } from "@shared/hiddenChars";
import type { Density } from "@shared/protocol/messages";
import type { RowId, ToolCallVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useExpanded, useFormat, useLocalActions, useLocalUi, useNow, useSend } from "../platform";
import { Badge, Codicon, Collapsible, IconButton, Spinner, Tabs } from "../ui";
import { bashCommand } from "./cards/BashCard";
import { Note, openFileRef, RawText, useOpenFile } from "./common";
import { defaultOpen } from "./density";
import { deniedByText, headerMeta, kindIcon, phaseText } from "./labels";
import { RawArguments, RawResult } from "./RawViews";
import { cardFor } from "./registry";
import "./tools.css";

export interface ToolCardProps {
  call: ToolCallVM;
  rowId: RowId;
  density: Density;
}

type View = "display" | "args" | "result";

function PhaseIndicator({ call }: { call: ToolCallVM }) {
  const format = useFormat();
  const running = call.phase === "running";
  const now = useNow(1000, running);
  switch (call.phase) {
    case "args":
      return (
        <span className="pia-tool__phase" data-phase="args">
          <Spinner />
          {phaseText("args")}
        </span>
      );
    case "running": {
      const elapsed = call.t0 !== undefined ? now - call.t0 : 0;
      return (
        <span className="pia-tool__phase" data-phase="running">
          <Spinner />
          {elapsed >= 1000
            ? l10n.t({
                message: "{0} {1}",
                args: [phaseText("running"), format.duration(elapsed, { whole: true })],
                comment: ["A tool phase followed by its elapsed time, for example 'Running 12s'"],
              })
            : phaseText("running")}
        </span>
      );
    }
    case "done":
      return (
        <span className="pia-tool__phase" data-phase="done">
          <Codicon name="check" label={phaseText("done")} />
        </span>
      );
    case "pending":
      return (
        <Badge tone="outline" icon="clock" className="pia-tool__phase">
          {phaseText("pending")}
        </Badge>
      );
    case "approval":
      return (
        <Badge tone="warning" icon="shield" className="pia-tool__phase">
          {phaseText("approval")}
        </Badge>
      );
    case "error":
      return (
        <Badge tone="error" icon="error" className="pia-tool__phase">
          {phaseText("error")}
        </Badge>
      );
    case "denied":
      return (
        <Badge tone="outline" icon="circle-slash" className="pia-tool__phase">
          {phaseText("denied")}
        </Badge>
      );
    case "aborted":
      return (
        <Badge tone="outline" icon="debug-stop" className="pia-tool__phase">
          {phaseText("aborted")}
        </Badge>
      );
  }
}

function headerTitle(call: ToolCallVM): string {
  if (call.kind === "bash") {
    // Invisible characters become labels here too: bidi controls must not reorder the title (audit C-1).
    const command = bashCommand(call);
    return revealHiddenText(command === undefined ? call.title : `$ ${command}`);
  }
  return call.title;
}

function ToolHeader({ call }: { call: ToolCallVM }) {
  const format = useFormat();
  const facts = call.result?.meta;
  const meta = headerMeta(call, format);
  const duration = call.t0 !== undefined && call.t1 !== undefined ? call.t1 - call.t0 : undefined;
  return (
    <>
      <Codicon name={kindIcon(call.kind)} className="pia-tool__icon" />
      <span className="pia-tool__heading">
        <span className="pia-tool__title pia-truncate" title={revealHiddenText(call.title)}>
          {headerTitle(call)}
        </span>
        {meta && <span className="pia-tool__meta">{meta}</span>}
      </span>
      <span className="pia-tool__status">
        {facts?.untrusted && (
          <Badge tone="warning" icon="shield">
            {l10n.t("External content")}
          </Badge>
        )}
        {facts?.limitReached && <Badge tone="warning">{l10n.t("Limit reached")}</Badge>}
        {facts?.trimmed && (
          <Badge tone="info" icon="fold">
            {l10n.t(
              "Trimmed to {0} of {1} tok",
              format.tokens(facts.trimmed.shownTokens),
              format.tokens(facts.trimmed.totalTokens),
            )}
          </Badge>
        )}
        {call.userEdited && <Badge tone="info">{l10n.t("Edited by you")}</Badge>}
        <PhaseIndicator call={call} />
        {call.result && (
          <span className="pia-tool__tokens" title={l10n.t("Estimated tokens this result added to the context")}>
            {l10n.t("≈{0} tok", format.tokens(call.result.estTokens))}
          </span>
        )}
        {duration !== undefined && <span className="pia-tool__duration">{format.duration(duration)}</span>}
      </span>
    </>
  );
}

function HeaderActions({ call }: { call: ToolCallVM }) {
  const open = useOpenFile();
  const send = useSend();
  const diffReady =
    (call.kind === "edit" || call.kind === "write") &&
    call.preview?.t === "diff" &&
    call.preview.final &&
    call.phase !== "args" &&
    call.phase !== "denied";
  if (!call.file && !diffReady) return null;
  return (
    <span className="pia-tool__actions">
      {diffReady && (
        <IconButton
          icon="diff"
          label={l10n.t("Open diff in editor")}
          onClick={() => send({ kind: "open.diff", toolCallId: call.id })}
        />
      )}
      {call.file && (
        <IconButton
          icon="go-to-file"
          label={l10n.t("Open {0}", call.file.path)}
          onClick={() => call.file && openFileRef(open, call.file)}
        />
      )}
    </span>
  );
}

function DeniedLine({ call }: { call: ToolCallVM }) {
  const denied = call.denied;
  if (call.phase !== "denied" || !denied) return null;
  return (
    <div className="pia-tool__denied">
      <Codicon name="circle-slash" />
      <span>{deniedByText(denied.by)}</span>
      {denied.feedback && <q className="pia-tool__feedback pia-prose">{denied.feedback}</q>}
    </div>
  );
}

function DisplayView({
  call,
  rowId,
  density,
  renderNested,
}: ToolCardProps & { renderNested: (call: ToolCallVM) => ReactNode }) {
  const { setDockSelection } = useLocalActions();
  const Body = cardFor(call);
  return (
    <>
      {call.phase === "approval" && call.approvalId && (
        <Note icon="shield">
          {l10n.t("Waiting for your decision in the approval dock.")}{" "}
          <button type="button" className="pia-link" onClick={() => setDockSelection(call.approvalId ?? null)}>
            {l10n.t("Show it")}
          </button>
        </Note>
      )}
      {call.phase === "denied" && call.denied?.reason && (
        <div className="pia-tool__refusal">
          <Note>{l10n.t("The model received this refusal:")}</Note>
          <RawText text={call.denied.reason} label={l10n.t("Refusal sent to the model")} />
        </div>
      )}
      <Body call={call} rowId={rowId} density={density} renderNested={renderNested} />
    </>
  );
}

const ToolCardView = memo(function ToolCardView({ call, rowId, density, depth }: ToolCardProps & { depth: number }) {
  const [open, setOpen] = useExpanded(call.id, defaultOpen(call, density));
  const [view, setView] = useState<View>("display");
  const selected = useLocalUi((local) => call.approvalId !== undefined && local.dockSelection === call.approvalId);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selected) root.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  const renderNested = useCallback(
    (child: ToolCallVM) => nestedCard(child, rowId, density, depth + 1),
    [rowId, density, depth],
  );

  return (
    <div
      ref={root}
      className="pia-tool"
      data-kind={call.kind}
      data-phase={call.phase}
      data-tool-id={call.id}
      data-row-id={rowId}
      data-depth={depth}
      data-selected={selected || undefined}
    >
      <Collapsible.Root open={open} onOpenChange={(next) => setOpen(next)}>
        <div className="pia-tool__header">
          <Collapsible.Trigger className="pia-tool__trigger">
            <ToolHeader call={call} />
          </Collapsible.Trigger>
          <HeaderActions call={call} />
        </div>
        <DeniedLine call={call} />
        <Collapsible.Panel className="pia-tool__panel">
          <Tabs.Root value={view} onValueChange={(value) => setView(value as View)}>
            <Tabs.List className="pia-tool__tabs" aria-label={l10n.t("Tool call view")}>
              <Tabs.Tab value="display">{l10n.t("Display")}</Tabs.Tab>
              <Tabs.Tab value="args">{l10n.t("Raw arguments")}</Tabs.Tab>
              <Tabs.Tab value="result">{l10n.t("Raw result")}</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="display" className="pia-tool__view">
              <DisplayView call={call} rowId={rowId} density={density} renderNested={renderNested} />
            </Tabs.Panel>
            <Tabs.Panel value="args" className="pia-tool__view">
              <RawArguments call={call} />
            </Tabs.Panel>
            <Tabs.Panel value="result" className="pia-tool__view">
              <RawResult call={call} />
            </Tabs.Panel>
          </Tabs.Root>
        </Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
});

/** A nested call (codemode child) as a compact card. Hoisted so ToolCardView can render itself. */
function nestedCard(call: ToolCallVM, rowId: RowId, density: Density, depth: number): ReactNode {
  return <ToolCardView call={call} rowId={rowId} density={density} depth={depth} />;
}

/** One tool call: header, then display / raw arguments / raw result. See the prop contract at the top. */
export const ToolCard = memo(function ToolCard({ call, rowId, density }: ToolCardProps) {
  return <ToolCardView call={call} rowId={rowId} density={density} depth={0} />;
});
