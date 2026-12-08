// ToolGroup: a run of tool calls rendered with the density rules for turns (design §7.2).
//
//   <ToolGroup groupKey={`tools:${turnId}`} density={density} items={[{ call, rowId }, …]} />
//
// focus     — one line "7 tool calls · ≈5.2K tok" that expands in place (expansion persisted under `groupKey`).
//             Edits, errors and calls waiting for approval stay visible below it while it is folded.
// standard  — every card, in order (each with its own default open state).
// verbose   — every card, in order, expanded.
//
// Lane 5 decides what a group is (usually the tool blocks of one turn, across its assistant rows).

import type { Density } from "@shared/protocol/messages";
import type { RowId, ToolCallVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, useMemo } from "react";
import { useExpanded, useFormat } from "../platform";
import { Codicon, Spinner } from "../ui";
import { isPinnedInFocus, summarizeCalls } from "./density";
import { ToolCard } from "./ToolCard";

export interface ToolRef {
  call: ToolCallVM;
  rowId: RowId;
}

export interface ToolGroupProps {
  items: readonly ToolRef[];
  density: Density;
  /** Stable key for the group's persisted expansion, for example `tools:<first row id>`. */
  groupKey: string;
}

function Cards({ items, density }: { items: readonly ToolRef[]; density: Density }) {
  return (
    <>
      {items.map(({ call, rowId }) => (
        <ToolCard key={call.id} call={call} rowId={rowId} density={density} />
      ))}
    </>
  );
}

const FocusGroup = memo(function FocusGroup({ items, groupKey }: { items: readonly ToolRef[]; groupKey: string }) {
  const format = useFormat();
  const [open, setOpen] = useExpanded(groupKey, false);
  const calls = useMemo(() => items.map((item) => item.call), [items]);
  const summary = useMemo(() => summarizeCalls(calls), [calls]);
  const pinned = useMemo(() => items.filter((item) => isPinnedInFocus(item.call)), [items]);
  const count = summary.count === 1 ? l10n.t("1 tool call") : l10n.t("{0} tool calls", format.integer(summary.count));
  return (
    <div className="pia-toolgroup" data-open={open || undefined}>
      <button type="button" className="pia-toolgroup__summary" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Codicon name={open ? "chevron-down" : "chevron-right"} />
        <Codicon name="tools" />
        <span>{count}</span>
        {summary.estTokens > 0 && (
          <span className="pia-muted">{l10n.t("≈{0} tok", format.tokens(summary.estTokens))}</span>
        )}
        {summary.running > 0 && (
          <span className="pia-toolgroup__running">
            <Spinner />
            {l10n.t("{0} running", summary.running)}
          </span>
        )}
        {summary.failed > 0 && <span className="pia-toolgroup__failed">{l10n.t("{0} failed", summary.failed)}</span>}
      </button>
      <div className="pia-toolgroup__cards">
        <Cards items={open ? items : pinned} density="focus" />
      </div>
    </div>
  );
});

/** A run of tool calls with the density rules applied. See the header comment. */
export const ToolGroup = memo(function ToolGroup({ items, density, groupKey }: ToolGroupProps) {
  if (density !== "focus") return <Cards items={items} density={density} />;
  // A group with only pinned calls has nothing to fold.
  if (items.every((item) => isPinnedInFocus(item.call))) return <Cards items={items} density={density} />;
  return <FocusGroup items={items} groupKey={groupKey} />;
});
