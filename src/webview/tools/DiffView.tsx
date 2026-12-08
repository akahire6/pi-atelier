// A light unified diff for reading (design §2 row 5): old and new line numbers, `+` / `−` markers that carry the
// meaning without color, collapsible hunks. Real review happens in VS Code's diff editor (`open.diff`).

import type { DiffHunkVM, DiffLineVM, DiffVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, useMemo, useState } from "react";
import { useFormat } from "../platform";
import { Button, Codicon } from "../ui";
import "./diff.css";

export interface DiffViewProps {
  diff: DiffVM;
  /** Opens the native diff editor; offered for opaque diffs and omitted hunks. */
  onOpen?: () => void;
}

const MARKER: Record<DiffLineVM["t"], string> = { add: "+", del: "−", ctx: " " };

function hunkHeader(hunk: DiffHunkVM): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}

const DiffLine = memo(function DiffLine({ line }: { line: DiffLineVM }) {
  return (
    <div className="pia-diff__line" data-t={line.t}>
      <span className="pia-diff__num" data-side="old">
        {line.old ?? ""}
      </span>
      <span className="pia-diff__num" data-side="new">
        {line.new ?? ""}
      </span>
      <span className="pia-diff__marker">{MARKER[line.t]}</span>
      <span className="pia-diff__text">{line.text === "" ? "\n" : line.text}</span>
    </div>
  );
});

function Hunk({ hunk }: { hunk: DiffHunkVM }) {
  const [open, setOpen] = useState(true);
  const added = hunk.lines.filter((line) => line.t === "add").length;
  const removed = hunk.lines.filter((line) => line.t === "del").length;
  return (
    <div className="pia-diff__hunk">
      <button type="button" className="pia-diff__hunk-header" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Codicon name={open ? "chevron-down" : "chevron-right"} />
        <span className="pia-mono">{hunkHeader(hunk)}</span>
        <span className="pia-diff__hunk-stats">{l10n.t("{0} added, {1} removed", added, removed)}</span>
      </button>
      {open && (
        <div className="pia-diff__lines">
          {hunk.lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional within a hunk
            <DiffLine key={index} line={line} />
          ))}
        </div>
      )}
    </div>
  );
}

export const DiffView = memo(function DiffView({ diff, onOpen }: DiffViewProps) {
  const format = useFormat();
  const width = useMemo(() => {
    let max = 1;
    for (const hunk of diff.hunks) {
      max = Math.max(max, hunk.oldStart + hunk.oldLines, hunk.newStart + hunk.newLines);
    }
    return String(max).length;
  }, [diff.hunks]);

  return (
    <figure
      className="pia-diff pia-mono"
      aria-label={l10n.t("Changes to {0}", diff.path)}
      style={{ ["--pia-diff-num-width" as string]: `${width}ch` }}
    >
      {diff.opaque === "binary" && (
        <p className="pia-diff__note">
          {l10n.t("Binary file: there is no inline diff.")}{" "}
          {onOpen && (
            <Button size="sm" variant="ghost" icon="diff" onClick={onOpen}>
              {l10n.t("Open diff in editor")}
            </Button>
          )}
        </p>
      )}
      {diff.opaque === "tooLarge" && (
        <p className="pia-diff__note">
          {l10n.t("The change is too large to show here.")}{" "}
          {onOpen && (
            <Button size="sm" variant="ghost" icon="diff" onClick={onOpen}>
              {l10n.t("Open diff in editor")}
            </Button>
          )}
        </p>
      )}
      {!diff.opaque && diff.hunks.length === 0 && <p className="pia-diff__note">{l10n.t("No changes.")}</p>}
      {diff.hunks.map((hunk, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: hunks only grow at the end while streaming
        <Hunk key={index} hunk={hunk} />
      ))}
      {diff.omittedHunks !== undefined && diff.omittedHunks > 0 && (
        <p className="pia-diff__note">
          {diff.omittedHunks === 1
            ? l10n.t("1 more hunk is not shown here.")
            : l10n.t("{0} more hunks are not shown here.", format.integer(diff.omittedHunks))}{" "}
          {onOpen && (
            <Button size="sm" variant="ghost" icon="diff" onClick={onOpen}>
              {l10n.t("Open diff in editor")}
            </Button>
          )}
        </p>
      )}
    </figure>
  );
});
