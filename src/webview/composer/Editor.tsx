// The editor: a native <textarea> with a highlight layer BEHIND it (README §10, spike (b), technique B).
//
// The textarea keeps its own text, caret, selection and IME preedit; it has a transparent background. The layer
// behind it mirrors the text with transparent glyphs and paints only the backgrounds of tokens (`@path`, a leading
// `/command`, a leading `!` / `!!`). Both layers share one box model (see `.pia-editor__layer` in composer.css):
// same padding, border, font, `white-space: pre-wrap; overflow-wrap: anywhere; line-break: strict;
// scrollbar-gutter: stable`, and the mirror ends with a zero-width space so a trailing newline gets its line.
// The mirror also hosts a zero-width anchor at the popup trigger, which positions the `@` / `/` popups at the caret.

import { type ComponentPropsWithoutRef, memo, type Ref, type UIEvent, useCallback, useRef } from "react";
import { type Segment, segmentDraft, splitSegmentsAt } from "./text";

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

interface MirrorProps {
  text: string;
  anchorAt: number | null;
  onAnchor(el: HTMLSpanElement | null): void;
}

function renderSegments(segments: readonly Segment[]) {
  return segments.map((segment) =>
    segment.kind ? (
      <mark key={segment.start} className="pia-editor__token" data-token={segment.kind}>
        {segment.text}
      </mark>
    ) : (
      <span key={segment.start}>{segment.text}</span>
    ),
  );
}

/** The highlight layer. Memoized on the text so caret moves do not re-render it. */
const Mirror = memo(function Mirror({ text, anchorAt, onAnchor }: MirrorProps) {
  const segments = segmentDraft(text);
  if (anchorAt === null) {
    return (
      <>
        {renderSegments(segments)}
        {ZERO_WIDTH_SPACE}
      </>
    );
  }
  const { before, after } = splitSegmentsAt(segments, anchorAt);
  return (
    <>
      {renderSegments(before)}
      <span ref={onAnchor} className="pia-editor__anchor" />
      {renderSegments(after)}
      {ZERO_WIDTH_SPACE}
    </>
  );
});

export interface EditorProps extends Omit<ComponentPropsWithoutRef<"textarea">, "value" | "children"> {
  value: string;
  textareaRef: Ref<HTMLTextAreaElement>;
  /** Offset of the open popup's trigger character, or null when no popup is open. */
  anchorAt: number | null;
  onAnchor(el: HTMLSpanElement | null): void;
  /** `shell` after a leading `!`: monospace, terminal styling. */
  mode: "text" | "shell";
}

export function Editor({
  value,
  textareaRef,
  anchorAt,
  onAnchor,
  mode,
  onScroll,
  className,
  ...textareaProps
}: EditorProps) {
  const mirror = useRef<HTMLDivElement>(null);
  const syncScroll = useCallback(
    (event: UIEvent<HTMLTextAreaElement>) => {
      if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
      onScroll?.(event);
    },
    [onScroll],
  );
  return (
    <div className="pia-editor" data-mode={mode}>
      <div ref={mirror} className="pia-editor__layer pia-editor__mirror" aria-hidden="true">
        <Mirror text={value} anchorAt={anchorAt} onAnchor={onAnchor} />
      </div>
      <textarea
        ref={textareaRef}
        className={`pia-editor__layer pia-editor__input${className ? ` ${className}` : ""}`}
        value={value}
        rows={1}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        onScroll={syncScroll}
        {...textareaProps}
      />
    </div>
  );
}

/** Keeps the mirror scrolled with the textarea after programmatic changes (the textarea may scroll on its own). */
export function syncMirrorScroll(textarea: HTMLTextAreaElement | null): void {
  const mirror = textarea?.parentElement?.querySelector<HTMLElement>(".pia-editor__mirror");
  if (mirror && textarea) mirror.scrollTop = textarea.scrollTop;
}
