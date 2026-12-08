// Extension UI that Pi extensions set and forget (design §11): widgets (`setWidget`, monospace text blocks with ANSI
// colors, collapsible, above or below the composer) and status chips (`setStatus`, one per key, in the footer).
// All text is raw extension output and is never translated.

import type { WidgetVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, type ReactNode, useMemo } from "react";
import { lineCount, useExpanded, useFormat, useShallow, useSnapshot } from "../platform";
import { type AnsiLine, parseAnsi } from "../tools";
import { Collapsible } from "../ui";
import "./approval.css";

function AnsiLines({ lines, inline }: { lines: readonly AnsiLine[]; inline: boolean }) {
  return (
    <>
      {lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
        <span key={index} className="pia-ansi-line">
          {inline && index > 0 ? " " : null}
          {line.map((segment, at) =>
            segment.cls || segment.style ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional within a line
              <span key={at} className={segment.cls} style={segment.style}>
                {segment.text}
              </span>
            ) : (
              segment.text
            ),
          )}
          {inline ? null : "\n"}
        </span>
      ))}
    </>
  );
}

/**
 * Text with ANSI color codes, rendered as styled spans (no HTML is ever interpreted). `inline` joins the lines with
 * spaces (status chips); otherwise each line ends with a newline (for a `<pre>`).
 */
export const AnsiText = memo(function AnsiText({ text, inline = false }: { text: string; inline?: boolean }) {
  const lines = useMemo(() => parseAnsi(text), [text]);
  return <AnsiLines lines={lines} inline={inline} />;
});

const Widget = memo(function Widget({ widget }: { widget: WidgetVM }) {
  const format = useFormat();
  const [open, setOpen] = useExpanded(`widget:${widget.key}`, true);
  const text = useMemo(() => widget.lines.join("\n"), [widget.lines]);
  return (
    <section className="pia-widget" data-placement={widget.placement} aria-label={widget.key}>
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <Collapsible.Trigger className="pia-widget__trigger">
          <span className="pia-widget__key pia-mono pia-truncate">{widget.key}</span>
          {!open && <span className="pia-muted pia-widget__count">{lineCount(widget.lines.length, format)}</span>}
        </Collapsible.Trigger>
        <Collapsible.Panel>
          <pre className="pia-widget__body pia-mono">
            <AnsiText text={text} />
          </pre>
        </Collapsible.Panel>
      </Collapsible.Root>
    </section>
  );
});

/** Extension widgets for one placement; mounted above and below the composer. Null when there are none. */
export function Widgets({ placement }: { placement: WidgetVM["placement"] }): ReactNode {
  const widgets = useSnapshot(useShallow((s) => s.ext.widgets.filter((widget) => widget.placement === placement)));
  if (widgets.length === 0) return null;
  return (
    <div className="pia-widgets" data-placement={placement}>
      {widgets.map((widget) => (
        <Widget key={widget.key} widget={widget} />
      ))}
    </div>
  );
}

/** Footer slot: extension status chips (`ext.statuses`), one per key, in key order. Null when there are none. */
export function StatusStrip(): ReactNode {
  const statuses = useSnapshot((s) => s.ext.statuses);
  const entries = useMemo(() => Object.entries(statuses).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), [statuses]);
  if (entries.length === 0) return null;
  return (
    <ul className="pia-status-strip" aria-label={l10n.t("Extension status")}>
      {entries.map(([key, value]) => (
        <li key={key} className="pia-status-chip pia-mono" title={key} data-key={key}>
          <AnsiText text={value} inline />
        </li>
      ))}
    </ul>
  );
}
