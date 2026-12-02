// Line-numbered code for read results, streamed file content and codemode scripts. Highlighting comes from lane 5's
// Shiki pipeline (`useHighlight`, lazy languages, plain text above its size limits); tokens are React spans, never
// innerHTML. Lines do not wrap, so the number gutter stays aligned.

import * as l10n from "@vscode/l10n";
import { memo, useMemo } from "react";
import { type CodeLines, resolveLanguage, useHighlight } from "../markdown";

export interface CodeViewProps {
  text: string;
  /** 1-based number of the first line. */
  startLine?: number;
  /** A fence-style language name (`ts`) or a file name / path whose extension names it. */
  lang?: string;
  /** Highlight once the text is final; streaming text stays plain (design §5.5). */
  highlight?: boolean;
  /** Accessible name ("src/auth.ts, lines 1–120"). */
  label?: string;
  maxLines?: number;
}

/** `ts` → `ts`; `src/auth.test.ts` → `ts`; `Makefile` → null. */
export function languageOf(lang: string | undefined): string | null {
  if (!lang) return null;
  const direct = resolveLanguage(lang);
  if (direct) return direct;
  const dot = lang.lastIndexOf(".");
  return dot >= 0 ? resolveLanguage(lang.slice(dot + 1)) : null;
}

function Highlighted({ lines }: { lines: CodeLines }) {
  return (
    <>
      {lines.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional lines of immutable output
        <span key={i}>
          {line.map((token, j) =>
            token.color || token.fontStyle ? (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: positional tokens of immutable output
                key={j}
                style={{
                  color: token.color,
                  fontStyle: token.fontStyle && token.fontStyle & 1 ? "italic" : undefined,
                  fontWeight: token.fontStyle && token.fontStyle & 2 ? "bold" : undefined,
                }}
              >
                {token.content}
              </span>
            ) : (
              token.content
            ),
          )}
          {i < lines.length - 1 ? "\n" : null}
        </span>
      ))}
    </>
  );
}

export const CodeView = memo(function CodeView({
  text,
  startLine = 1,
  lang,
  highlight = true,
  label,
  maxLines = 30,
}: CodeViewProps) {
  const { gutter, code, width } = useMemo(() => {
    const body = text.endsWith("\n") ? text.slice(0, -1) : text;
    const count = body === "" ? 1 : body.split("\n").length;
    const numbers: string[] = [];
    for (let i = 0; i < count; i++) numbers.push(String(startLine + i));
    return { gutter: numbers.join("\n"), code: body, width: String(startLine + count - 1).length };
  }, [text, startLine]);
  const language = languageOf(lang);
  const lines = useHighlight(code, language, highlight && language !== null);

  return (
    <figure
      className="pia-code pia-mono"
      data-lang={language ?? undefined}
      aria-label={label ?? l10n.t("Code")}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
      tabIndex={0}
      style={{ maxHeight: `calc(${maxLines} * 1.4em + 2 * var(--pia-space-3))` }}
    >
      <pre className="pia-code__gutter" aria-hidden="true" style={{ width: `${width + 1}ch` }}>
        {gutter}
      </pre>
      <pre className="pia-code__text" data-highlighted={lines ? true : undefined}>
        {lines ? <Highlighted lines={lines} /> : code}
      </pre>
    </figure>
  );
});
