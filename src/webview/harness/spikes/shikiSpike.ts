// Spike (design §22.3): Shiki core + the JavaScript regex engine (no WASM) under the webview CSP, with themes and
// languages loaded by dynamic `import()` that must resolve relative to the bundle (`base: "./"`).
//
// Tokens are rendered with DOM APIs (no innerHTML), as the real CodeBlock will do with React elements.
// Results go to the page and to `window.__spike`; CSP violations are collected from `securitypolicyviolation`.

import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { type SpikeReport, setReport } from "./report";

const SAMPLES: Record<string, string> = {
  typescript: `export async function refreshToken(): Promise<string> {\n  const cached = getToken();\n  if (!isExpiring(cached)) return cached;\n  const t = await refresh(); // network\n  cache.set(t);\n  return \`token:\${t}\`;\n}\n`,
  tsx: `export function Row({ row }: { row: RowVM }) {\n  return <div className="row" data-id={row.id}>{row.text}</div>;\n}\n`,
  python: `def refresh(token: str) -> str:\n    """Refresh when close to expiry."""\n    if expiring(token):\n        return client.refresh(token)\n    return token\n`,
  bash: `#!/usr/bin/env bash\nset -euo pipefail\nfor f in src/*.ts; do\n  npx vitest run "$f" || echo "failed: $f" >&2\ndone\n`,
  json: `{\n  "name": "pi-atelier",\n  "version": "0.1.0",\n  "private": true\n}\n`,
  rust: `fn main() {\n    let token = refresh().await?;\n    println!("{}", token);\n}\n`,
  go: `func Refresh(ctx context.Context) (string, error) {\n\treturn client.Do(ctx, "refresh")\n}\n`,
  markdown: "# Title\n\nSome **bold** text and `code`.\n\n```ts\nconst x: number = 1;\n```\n",
  diff: "--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -38,3 +38,4 @@\n-  const t = getToken();\n+  const t = await refresh();\n+  cache.set(t);\n",
};

/** Lazy loaders, as the real highlighter will keep them: one chunk per language, fetched on first use. */
const LANGS: Record<string, () => Promise<unknown>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
};

function big(code: string, lines: number): string {
  const out: string[] = [];
  while (out.length < lines) out.push(...code.split("\n"));
  return out.slice(0, lines).join("\n");
}

function render(target: HTMLElement, highlighter: HighlighterCore, lang: string, code: string, theme: string): void {
  const { tokens, bg, fg } = highlighter.codeToTokens(code, { lang, theme });
  const pre = document.createElement("pre");
  pre.className = "sh-pre";
  pre.style.background = bg ?? "";
  pre.style.color = fg ?? "";
  const title = document.createElement("div");
  title.className = "sh-title";
  title.textContent = `${lang} · ${theme}`;
  pre.appendChild(title);
  for (const line of tokens) {
    const row = document.createElement("div");
    for (const token of line) {
      const span = document.createElement("span");
      span.textContent = token.content;
      if (token.color) span.style.color = token.color;
      if (token.fontStyle && token.fontStyle & 1) span.style.fontStyle = "italic";
      row.appendChild(span);
    }
    if (line.length === 0) row.textContent = "​";
    pre.appendChild(row);
  }
  target.appendChild(pre);
}

export async function runShikiSpike(target: HTMLElement): Promise<SpikeReport> {
  const violations: string[] = [];
  document.addEventListener("securitypolicyviolation", (event) => {
    violations.push(`${event.violatedDirective} ${event.blockedURI}`);
  });
  const errors: string[] = [];
  const timings: Record<string, number> = {};

  const t0 = performance.now();
  const highlighter = await createHighlighterCore({
    themes: [import("shiki/themes/dark-plus.mjs"), import("shiki/themes/light-plus.mjs")],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  timings.createMs = Math.round(performance.now() - t0);

  for (const [lang, load] of Object.entries(LANGS)) {
    const start = performance.now();
    try {
      await highlighter.loadLanguage(load() as Parameters<HighlighterCore["loadLanguage"]>[0]);
      timings[`load:${lang}`] = Math.round(performance.now() - start);
      render(target, highlighter, lang, SAMPLES[lang] ?? "", lang === "python" ? "light-plus" : "dark-plus");
    } catch (error) {
      errors.push(`${lang}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Throughput: a 400-line TypeScript file, highlighted after the language is warm.
  const code = big(SAMPLES.typescript ?? "", 400);
  const h0 = performance.now();
  highlighter.codeToTokens(code, { lang: "typescript", theme: "dark-plus" });
  timings.highlight400LinesMs = Math.round(performance.now() - h0);

  await new Promise((resolve) => setTimeout(resolve, 50));
  const report: SpikeReport = {
    spike: "shiki",
    ok: errors.length === 0 && violations.length === 0,
    errors,
    cspViolations: violations,
    timings,
    loadedLanguages: highlighter.getLoadedLanguages().length,
  };
  setReport(report);
  return report;
}
