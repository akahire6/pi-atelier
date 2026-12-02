// Math (design §5.6): KaTeX from a lazy chunk, loaded the first time a math token is shown while
// `config.renderMath` is on. Until it has loaded, and when the setting is off, the TeX source is shown as code.
//
// KaTeX output is inserted with `dangerouslySetInnerHTML`: the single reviewed exception to "no innerHTML"
// (design §16). It is safe because KaTeX builds the markup itself from the TeX source with `trust: false` (no
// \href, \url, \includegraphics or \htmlClass), so no attacker-controlled markup or URL reaches the DOM.

import { memo, useEffect, useSyncExternalStore } from "react";

type Katex = typeof import("katex").default;

let katex: Katex | null = null;
let loading: Promise<void> | null = null;
let failed = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Starts loading KaTeX and its stylesheet (once). */
export function loadKatex(): Promise<void> {
  loading ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")])
    .then(([module]) => {
      katex = module.default;
    })
    .catch(() => {
      failed = true;
    })
    .finally(() => {
      for (const listener of [...listeners]) listener();
    });
  return loading;
}

const CACHE_LIMIT = 500;
const rendered = new Map<string, string>();

function render(engine: Katex, tex: string, display: boolean): string {
  const key = `${display ? "D" : "I"}${tex}`;
  let html = rendered.get(key);
  if (html === undefined) {
    html = engine.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      trust: false,
      strict: "ignore",
      output: "htmlAndMathml",
      maxExpand: 500,
      maxSize: 50,
    });
    rendered.set(key, html);
    if (rendered.size > CACHE_LIMIT) {
      const oldest = rendered.keys().next().value;
      if (oldest !== undefined) rendered.delete(oldest);
    }
  }
  return html;
}

export interface MathProps {
  tex: string;
  display: boolean;
  /** `config.renderMath`. */
  enabled: boolean;
}

/** `$…$` / `$$…$$`: rendered math, or the source as code while KaTeX loads, when it failed, or when disabled. */
export const MathView = memo(function MathView({ tex, display, enabled }: MathProps) {
  const engine = useSyncExternalStore(
    subscribe,
    () => katex,
    () => katex,
  );
  useEffect(() => {
    if (enabled && !engine && !failed) void loadKatex();
  }, [enabled, engine]);

  if (!enabled || !engine) {
    const source = display ? `$$${tex}$$` : `$${tex}$`;
    return display ? (
      <pre className="pia-md-math pia-md-math--source pia-mono" data-display="">
        {source}
      </pre>
    ) : (
      <code className="pia-md-math pia-md-math--source">{source}</code>
    );
  }
  const html = render(engine, tex, display);
  const Tag = display ? "div" : "span";
  return (
    <Tag
      className="pia-md-math"
      {...(display ? { "data-display": "" } : {})}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: reviewed exception (design §16): KaTeX output, trust: false
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
