// The `article` around every transcript row (design §14): accessible name (who, when), position in the feed, the
// roving tabindex, and the out-of-context dimming after a compaction (design §7.1).

import type { RowVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import type { ReactNode } from "react";
import { usePlatform } from "../platform";
import { Badge, cx } from "../ui";
import { useTranscriptView } from "./context";

export interface RowPosition {
  /** 1-based position in the whole session (loaded or not): `page.hiddenBefore` + index + 1. */
  posInSet: number;
  /** The row that takes Tab focus in the feed (roving tabindex). */
  active: boolean;
}

function kindName(row: RowVM): string {
  switch (row.kind) {
    case "user":
      return l10n.t("You");
    case "assistant":
      return l10n.t("Pi");
    case "userBash":
      return l10n.t("Shell command");
    case "compaction":
      return l10n.t("Context compaction");
    case "branchSummary":
      return l10n.t("Branch summary");
    case "custom":
      return l10n.t("Extension message");
    case "system":
      return l10n.t("System prompt and tools");
    case "notice":
      return l10n.t("Notice");
  }
}

/** "You, 14:02" — the article's accessible name. */
export function rowName(row: RowVM, time: string | null): string {
  const who = kindName(row);
  return time ? l10n.t("{0}, {1}", who, time) : who;
}

export function RowShell({
  row,
  position,
  className,
  onArm,
  children,
}: {
  row: RowVM;
  position: RowPosition;
  className?: string;
  /** Called when the pointer enters the row or focus moves into it (rows mount their hover actions then). */
  onArm?: () => void;
  children: ReactNode;
}) {
  const { format } = useTranscriptView();
  // The page's clock decides what "today" is (the harness replays fixtures on their own clock).
  const now = usePlatform().now();
  const time = row.ts !== undefined ? format.time(row.ts, now) : null;
  const outOfContext = row.inContext === false;
  return (
    <article
      className={cx("pia-row", className)}
      data-row-id={row.id}
      data-kind={row.kind}
      {...(outOfContext ? { "data-out-of-context": "" } : {})}
      aria-label={rowName(row, time)}
      aria-posinset={position.posInSet}
      aria-setsize={-1}
      tabIndex={position.active ? 0 : -1}
      {...(onArm ? { onPointerEnter: onArm, onFocus: onArm } : {})}
    >
      {children}
      {outOfContext && <span className="pia-sr-only">{l10n.t("Not in the model's context any more")}</span>}
    </article>
  );
}

/** Small header facts shared by rows: the Pi `/tree` label and, when enabled, the time. */
export function RowMeta({ row }: { row: RowVM }) {
  const { format, showTimestamps } = useTranscriptView();
  const now = usePlatform().now();
  return (
    <>
      {row.label && (
        <Badge tone="outline" icon="tag" className="pia-row__label" title={l10n.t("Label")}>
          {row.label}
        </Badge>
      )}
      {showTimestamps && row.ts !== undefined && (
        <time className="pia-row__time" dateTime={new Date(row.ts).toISOString()}>
          {format.time(row.ts, now)}
        </time>
      )}
    </>
  );
}
