// <Markdown text streaming /> — the streaming Markdown renderer (design §5).
//
//   1. `lexIncremental` splits the text into top-level blocks, re-lexing only from the last block when text is
//      appended.
//   2. Every block is a memoized segment keyed by its `raw` text plus the hash of the link reference definitions,
//      so while an answer streams only the last block re-renders.
//   3. While `streaming`, the last block goes through `remend` first, which closes unfinished inline syntax (an open
//      `**`, a code span, a half-typed link) so the text does not flicker between literal markers and formatting.
//   4. Tokens become React elements (./render); fences stay plain until they close, then Shiki highlights them.

import type { Token } from "marked";
import { memo, useMemo, useRef } from "react";
import remend from "remend";
import { useConfig } from "../platform";
import { cx } from "../ui";
import { type LexState, lexIncremental, lexTail } from "./lexer";
import { type RenderOptions, RenderOptionsContext, renderBlocks } from "./render";
import "./markdown.css";

export interface MarkdownProps {
  /** Markdown source. May grow between renders while `streaming`. */
  text: string;
  /** The text is still being produced: the last block is completed with `remend`, an open fence stays plain. */
  streaming?: boolean;
  className?: string;
}

const OPTIONS: Record<"math" | "plain", Record<"tail" | "stable", RenderOptions>> = {
  math: { tail: { math: true, streaming: true }, stable: { math: true, streaming: false } },
  plain: { tail: { math: false, streaming: true }, stable: { math: false, streaming: false } },
};

const REMEND_OPTIONS = { linkMode: "text-only" as const, inlineKatex: false };

interface SegmentProps {
  /** Memo key: the segment re-renders only when this changes (or a context it reads does). */
  memoKey: string;
  tokens: Token[];
  options: RenderOptions;
}

const Segment = memo(
  function Segment({ tokens, options }: SegmentProps) {
    return <RenderOptionsContext value={options}>{renderBlocks(tokens)}</RenderOptionsContext>;
  },
  (a, b) => a.memoKey === b.memoKey && a.options === b.options,
);

interface Segments {
  stable: Array<{ index: number; memoKey: string; tokens: Token[] }>;
  tail: { index: number; memoKey: string; tokens: Token[] } | null;
}

/** Splits lexed blocks into memoized segments; with `streaming`, the last block is completed with remend. */
export function segmentsOf(lexed: LexState, streaming: boolean): Segments {
  const { tokens, refHash, links } = lexed;
  let tailIndex = tokens.length;
  if (streaming) {
    tailIndex = tokens.length - 1;
    while (tailIndex > 0 && tokens[tailIndex]?.type === "space") tailIndex--;
    if (tailIndex < 0) tailIndex = tokens.length;
  }
  const stable: Segments["stable"] = [];
  for (let i = 0; i < tailIndex; i++) {
    const token = tokens[i];
    if (!token || token.type === "space" || token.type === "def") continue;
    stable.push({ index: i, memoKey: `${refHash}\u0000${token.raw}`, tokens: [token] });
  }
  let tail: Segments["tail"] = null;
  if (tailIndex < tokens.length) {
    let raw = "";
    for (let i = tailIndex; i < tokens.length; i++) raw += tokens[i]?.raw ?? "";
    const completed = remend(raw, REMEND_OPTIONS);
    tail = { index: tailIndex, memoKey: `tail\u0000${refHash}\u0000${completed}`, tokens: lexTail(completed, links) };
  }
  return { stable, tail };
}

export const Markdown = memo(function Markdown({ text, streaming = false, className }: MarkdownProps) {
  const math = useConfig((c) => c.renderMath);
  const previous = useRef<LexState | null>(null);
  const lexed = useMemo(() => {
    const next = lexIncremental(previous.current, text);
    previous.current = next;
    return next;
  }, [text]);
  const segments = useMemo(() => segmentsOf(lexed, streaming), [lexed, streaming]);
  const options = OPTIONS[math ? "math" : "plain"];

  return (
    <div className={cx("pia-md pia-prose", className)} data-streaming={streaming ? "" : undefined}>
      {segments.stable.map((segment) => (
        <Segment key={segment.index} memoKey={segment.memoKey} tokens={segment.tokens} options={options.stable} />
      ))}
      {segments.tail && (
        <Segment
          key={segments.tail.index}
          memoKey={segments.tail.memoKey}
          tokens={segments.tail.tokens}
          options={options.tail}
        />
      )}
    </div>
  );
});
