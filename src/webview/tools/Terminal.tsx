// ANSI-colored terminal output. While a command runs, the box shows about 12 lines and follows the end
// (unless the user scrolled up); everything received so far stays scrollable.

import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { cx } from "../ui";
import { type AnsiLine, parseAnsi } from "./ansi";
import "./terminal.css";

export interface TerminalProps {
  text: string;
  /** Accessible name of the output region ("Output of npm test"). */
  label: string;
  /** Keep the view scrolled to the end as text arrives. */
  follow?: boolean;
  /** Visible height in lines before the box scrolls. */
  maxLines?: number;
  className?: string;
}

function Line({ line }: { line: AnsiLine }) {
  return (
    <span className="pia-term__line">
      {line.map((segment, index) =>
        segment.cls || segment.style ? (
          // Segments are positional and never reordered.
          // biome-ignore lint/suspicious/noArrayIndexKey: stable order within a line
          <span key={index} className={segment.cls} style={segment.style}>
            {segment.text}
          </span>
        ) : (
          segment.text
        ),
      )}
      {"\n"}
    </span>
  );
}

export const Terminal = memo(function Terminal({ text, label, follow, maxLines = 24, className }: TerminalProps) {
  const lines = useMemo(() => parseAnsi(text), [text]);
  const box = useRef<HTMLElement>(null);
  const pinned = useRef(true);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !follow || !pinned.current) return;
    el.scrollTop = el.scrollHeight;
  });

  return (
    <figure
      ref={box}
      className={cx("pia-term pia-mono", className)}
      style={{ maxHeight: `calc(${maxLines} * 1.4em + 2 * var(--pia-space-3))` }}
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable output needs keyboard access
      tabIndex={0}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
      }}
    >
      <pre className="pia-term__pre">
        {lines.map((line, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: output lines are append-only
          <Line key={index} line={line} />
        ))}
      </pre>
    </figure>
  );
});
