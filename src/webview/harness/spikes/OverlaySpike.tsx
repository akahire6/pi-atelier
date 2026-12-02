// Spike (design §22.2): a plain <textarea> with an absolutely positioned highlight overlay that mirrors its text,
// tested with wrapped long lines and IME composition. Two techniques side by side:
//
//   A "colored text":  the textarea's own text is transparent (caret visible); the overlay below draws the text,
//                      coloring `@path#L1-L2`, a leading `/command` and a leading `!` / `!!`.
//   B "underlay":      the textarea draws its text natively; the overlay below has transparent text and only paints
//                      backgrounds behind the tokens. IME preedit, selection and the caret are all native.
//
// `auto=1` measures alignment (overlay height vs textarea scrollHeight for many strings and widths). The IME part
// is driven from outside with CDP `Input.imeSetComposition` (see README); the page exposes `window.__overlay`.

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createCompositionGuard } from "../../platform/keys";
import { type SpikeReport, setReport } from "./report";

type Kind = "ref" | "command" | "shell";
interface Segment {
  text: string;
  kind?: Kind;
}

/** Splits the draft into plain text and highlighted tokens. */
export function segments(text: string): Segment[] {
  const out: Segment[] = [];
  let rest = text;
  const lead = /^(\/[\w.-]+|!!?)/.exec(rest);
  if (lead?.[0]) {
    out.push({ text: lead[0], kind: lead[0].startsWith("/") ? "command" : "shell" });
    rest = rest.slice(lead[0].length);
  }
  const ref = /@[^\s@]+/g;
  let last = 0;
  for (const match of rest.matchAll(ref)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ text: rest.slice(last, index) });
    out.push({ text: match[0], kind: "ref" });
    last = index + match[0].length;
  }
  if (last < rest.length) out.push({ text: rest.slice(last) });
  return out;
}

export const ALIGNMENT_SAMPLES = [
  "fix the token refresh in @src/auth.ts#L10-L24 and run the tests",
  "@src/very/long/path/that/never/breaks/because/it/has/no/spaces/at/all/and/keeps/going/component.test.tsx#L100-L200",
  "トークン更新の不具合を直して、@src/auth.ts の変更点を日本語で説明してください。句読点、括弧（例）や「かぎ括弧」も含めて折り返しを確認します。",
  "/compact focus on the payment module and keep the open questions",
  "!! git log --oneline --graph --decorate --all | head -n 50",
  "emoji 👩‍💻🧑🏽‍🔬 and ZWJ sequences 🏳️‍🌈 next to @README.md and a very_long_identifier_without_any_breaks_whatsoever_here",
  "tabs\tand    multiple   spaces\n\nand blank lines\n  indented line\n",
  "https://example.com/a/really/long/url?with=query&params=that&go=on&and=on&forever=true#fragment",
  "한국어 텍스트와 English mixed 文本 混合 with @src/i18n/ko.json and more words to wrap around the edge",
  "ข้อความภาษาไทยไม่มีช่องว่างระหว่างคำซึ่งทำให้การตัดบรรทัดยากขึ้น @src/th.ts",
];

export const ALIGNMENT_WIDTHS = [240, 320, 480, 700];

function Editor({
  variant,
  value,
  onChange,
  onSend,
  width,
}: {
  variant: "A" | "B";
  value: string;
  onChange(value: string): void;
  onSend(): void;
  width: number;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const guard = useMemo(() => createCompositionGuard(), []);
  const parts = useMemo(() => segments(value), [value]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 240)}px`;
    if (overlay.current) overlay.current.scrollTop = el.scrollTop;
  });

  return (
    <div className={`ov-editor ov-${variant}`} style={{ width }} data-variant={variant}>
      <div ref={overlay} className="ov-overlay" aria-hidden="true">
        {parts.map((part, index) =>
          part.kind ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional
            <mark key={index} className={`ov-mark ov-${part.kind}`}>
              {part.text}
            </mark>
          ) : (
            part.text
          ),
        )}
        {"​"}
      </div>
      <textarea
        ref={area}
        className="ov-area"
        aria-label={`Message (variant ${variant})`}
        value={value}
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onScroll={(event) => {
          if (overlay.current) overlay.current.scrollTop = event.currentTarget.scrollTop;
        }}
        onCompositionStart={guard.onCompositionStart}
        onCompositionEnd={guard.onCompositionEnd}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !guard.isComposing(event)) {
            event.preventDefault();
            onSend();
          }
        }}
      />
    </div>
  );
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

export function OverlaySpike() {
  const params = new URLSearchParams(location.search);
  const auto = params.get("auto") === "1";
  const [value, setValue] = useState(ALIGNMENT_SAMPLES[0] ?? "");
  const [width, setWidth] = useState(320);
  const [sends, setSends] = useState<string[]>([]);
  const [result, setResult] = useState<string>("");
  const valueRef = useRef(value);
  valueRef.current = value;

  // Hooks for the external IME driver.
  (window as unknown as { __overlay?: unknown }).__overlay = {
    sends: () => sends.length,
    value: () => valueRef.current,
    overlayText: (variant: "A" | "B") =>
      (document.querySelector(`[data-variant="${variant}"] .ov-overlay`)?.textContent ?? "").replace(/​$/, ""),
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per page load
  useLayoutEffect(() => {
    if (!auto) return;
    let cancelled = false;
    const run = async () => {
      const mismatches: string[] = [];
      let checks = 0;
      for (const w of ALIGNMENT_WIDTHS) {
        for (const sample of ALIGNMENT_SAMPLES) {
          if (cancelled) return;
          setWidth(w);
          setValue(sample);
          await nextFrame();
          await nextFrame();
          for (const variant of ["A", "B"] as const) {
            const root = document.querySelector(`[data-variant="${variant}"]`);
            const area = root?.querySelector("textarea");
            const over = root?.querySelector<HTMLElement>(".ov-overlay");
            if (!area || !over) continue;
            checks++;
            // Same box model, so equal content heights mean the same number of wrapped lines.
            if (area.scrollHeight !== over.scrollHeight) {
              mismatches.push(
                `${variant} w=${w} "${sample.slice(0, 24)}…": textarea ${area.scrollHeight}px vs overlay ${over.scrollHeight}px`,
              );
            }
          }
        }
      }
      setValue(ALIGNMENT_SAMPLES[0] ?? "");
      setWidth(320);
      const report: SpikeReport = { spike: "overlay", ok: mismatches.length === 0, checks, mismatches };
      setResult(`${checks} checks, ${mismatches.length} height mismatches`);
      setReport(report);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="ov-page">
      <p>
        Type, paste long paths, or compose Japanese with an IME. Enter sends (counted below), Shift+Enter is a newline.
        A = transparent textarea text over a colored overlay; B = native text over a background-only underlay.
      </p>
      <label>
        Width{" "}
        <input type="range" min={200} max={800} value={width} onChange={(e) => setWidth(Number(e.target.value))} />{" "}
        {width}
        px
      </label>
      <div className="ov-pair">
        <Editor
          variant="A"
          value={value}
          onChange={setValue}
          width={width}
          onSend={() => setSends((s) => [...s, value])}
        />
        <Editor
          variant="B"
          value={value}
          onChange={setValue}
          width={width}
          onSend={() => setSends((s) => [...s, value])}
        />
      </div>
      <p data-testid="sends">sends: {sends.length}</p>
      {result && <p data-testid="result">{result}</p>}
    </div>
  );
}
