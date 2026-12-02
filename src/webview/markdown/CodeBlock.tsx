// A fenced code block: a header with the language and a copy button, then the code. Plain text while the fence is
// still streaming (`open`); highlighted with Shiki once it has closed (design §5.5). Tokens are React spans.

import * as l10n from "@vscode/l10n";
import { memo, useEffect, useRef, useState } from "react";
import { useChat, useSend } from "../platform";
import { IconButton } from "../ui";
import {
  type CodeLines,
  cachedHighlight,
  canHighlight,
  highlightCode,
  prepareLanguage,
  resolveLanguage,
} from "./highlight";

export interface CodeBlockProps {
  code: string;
  /** The fence's info string (`ts`, `python`, …). Unknown languages stay plain. */
  lang?: string | undefined;
  /** The closing fence has not arrived: show plain text, do not highlight yet. */
  open?: boolean;
  /** Hide the header (language + copy), for embedding in other cards. */
  bare?: boolean;
}

/** Highlighted lines for `code`, or null while loading / for plain text. Reads the cache synchronously first. */
export function useHighlight(code: string, lang: string | null, enabled: boolean): CodeLines | null {
  const theme = useChat((s) => s.theme);
  const known = lang && enabled ? (cachedHighlight(code, lang, theme) ?? null) : null;
  const [state, setState] = useState<{ key: string; lines: CodeLines } | null>(null);
  const key = `${theme}\u0000${lang ?? ""}\u0000${code}`;

  useEffect(() => {
    if (!lang || !enabled || known || !canHighlight(code)) return;
    let cancelled = false;
    void highlightCode(code, lang, theme).then((lines) => {
      if (!cancelled && lines) setState({ key, lines });
    });
    return () => {
      cancelled = true;
    };
  }, [code, lang, enabled, known, theme, key]);

  if (known) return known;
  return state?.key === key ? state.lines : null;
}

function Lines({ lines }: { lines: CodeLines }) {
  return (
    <>
      {lines.map((line, i) => (
        // Lines are positional; a highlighted block is replaced as a whole when its code changes.
        // biome-ignore lint/suspicious/noArrayIndexKey: positional lines of immutable output
        <span key={i} className="pia-md-code__line">
          {line.map((token, j) =>
            token.color || token.fontStyle ? (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: positional tokens of immutable output
                key={j}
                style={{
                  color: token.color,
                  fontStyle: token.fontStyle && token.fontStyle & 1 ? "italic" : undefined,
                  fontWeight: token.fontStyle && token.fontStyle & 2 ? "bold" : undefined,
                  textDecoration: token.fontStyle && token.fontStyle & 4 ? "underline" : undefined,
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

function CopyButton({ code }: { code: string }) {
  const send = useSend();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <IconButton
      icon={copied ? "check" : "copy"}
      label={copied ? l10n.t("Copied") : l10n.t("Copy code")}
      // A native title instead of a tooltip root: transcripts hold many code blocks.
      tooltip={false}
      title={copied ? l10n.t("Copied") : l10n.t("Copy code")}
      className="pia-md-code__copy"
      onClick={() => {
        send({ kind: "copy", text: code });
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1500);
      }}
    />
  );
}

export const CodeBlock = memo(function CodeBlock({ code, lang, open = false, bare = false }: CodeBlockProps) {
  const language = resolveLanguage(lang);
  const lines = useHighlight(code, language, !open);
  const theme = useChat((s) => s.theme);
  // While the fence streams, load and warm its language so the closed fence highlights without a long task.
  useEffect(() => {
    if (open && language) prepareLanguage(language, theme);
  }, [open, language, theme]);
  const text = code.endsWith("\n") ? code.slice(0, -1) : code;
  const label = (lang ?? "").trim().split(/\s/, 1)[0] ?? "";

  return (
    <div className="pia-md-code" data-lang={language ?? undefined} data-open={open ? "" : undefined}>
      {!bare && (
        <div className="pia-md-code__header">
          <span className="pia-md-code__lang">{label || l10n.t("Code")}</span>
          {open && <span className="pia-md-code__streaming">{l10n.t("Writing…")}</span>}
          <CopyButton code={text} />
        </div>
      )}
      <pre
        className="pia-md-code__pre pia-mono"
        data-highlighted={lines ? "" : undefined}
        // A scrollable region must be reachable by keyboard.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: horizontally scrollable code
        tabIndex={0}
      >
        <code>{lines ? <Lines lines={lines} /> : text}</code>
      </pre>
    </div>
  );
});
