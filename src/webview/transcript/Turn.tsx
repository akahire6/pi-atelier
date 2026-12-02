// A turn (a user row and everything up to the next one) and the per-row dispatcher. Turns are memoized on the
// identity of their rows, rows on their own identity: `applyDelta` keeps untouched rows identical, so a streaming
// flush re-renders one turn and one row.

import type { Density } from "@shared/protocol/messages";
import type { RowVM } from "@shared/protocol/viewmodel";
import { memo, useMemo, useRef } from "react";
import type { ToolRef } from "../tools";
import { AssistantRow, type ToolLayout } from "./AssistantRow";
import { BranchSummaryRow, CompactionRow, CustomRow, NoticeRow, SystemRow, UserBashRow } from "./OtherRows";
import { sameRows, sameToolRefs, type Turn, toolRefsOf } from "./turns";
import { UserRow } from "./UserRow";

const CARDS: ToolLayout = { fold: false };
const FOLD: ToolLayout = { fold: true };

interface RowProps {
  row: RowVM;
  posInSet: number;
  active: boolean;
  tools: ToolLayout;
}

export const Row = memo(
  function Row({ row, posInSet, active, tools }: RowProps) {
    const position = { posInSet, active };
    switch (row.kind) {
      case "user":
        return <UserRow row={row} position={position} />;
      case "assistant":
        return <AssistantRow row={row} position={position} tools={tools} />;
      case "userBash":
        return <UserBashRow row={row} position={position} />;
      case "compaction":
        return <CompactionRow row={row} position={position} />;
      case "branchSummary":
        return <BranchSummaryRow row={row} position={position} />;
      case "custom":
        return <CustomRow row={row} position={position} />;
      case "system":
        return <SystemRow row={row} position={position} />;
      case "notice":
        return <NoticeRow row={row} position={position} />;
      default:
        return null;
    }
  },
  (a, b) => a.row === b.row && a.posInSet === b.posInSet && a.active === b.active && a.tools === b.tools,
);

export interface TurnProps {
  turn: Turn;
  /** `aria-posinset` of the turn's first row. Unchanged when older rows are prepended. */
  base: number;
  /** The roving-tabindex row when it is in this turn, else null. */
  activeId: string | null;
  density: Density;
  /** The newest turn: no `content-visibility` (it is on screen and growing). */
  last: boolean;
}

function useStableToolRefs(rows: readonly RowVM[]): readonly ToolRef[] {
  const previous = useRef<readonly ToolRef[]>([]);
  const next = toolRefsOf(rows);
  if (!sameToolRefs(next, previous.current)) previous.current = next;
  return previous.current;
}

export const TurnView = memo(
  function TurnView({ turn, base, activeId, density, last }: TurnProps) {
    const refs = useStableToolRefs(turn.rows);
    const key = `tools:${turn.key}`;
    const group = useMemo<ToolLayout>(() => ({ fold: true, group: { key, items: refs } }), [key, refs]);
    const host = density === "focus" ? refs[0]?.rowId : undefined;

    return (
      <div className="pia-turn" data-turn={turn.key} {...(last ? { "data-last": "" } : {})}>
        {turn.rows.map((row, i) => (
          <Row
            key={row.id}
            row={row}
            posInSet={base + i}
            active={row.id === activeId}
            tools={density !== "focus" ? CARDS : row.id === host ? group : FOLD}
          />
        ))}
      </div>
    );
  },
  (a, b) =>
    a.turn.key === b.turn.key &&
    sameRows(a.turn.rows, b.turn.rows) &&
    a.base === b.base &&
    a.activeId === b.activeId &&
    a.density === b.density &&
    a.last === b.last,
);
