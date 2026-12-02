// Syntax highlighting with Shiki's core and its JavaScript regex engine (no WASM, so the CSP stays strict; spike
// §10 (c)). Everything is lazy: the core, each theme and each language is its own chunk, fetched on first use.
// Results are plain token arrays (rendered as React spans by CodeBlock), cached in a small LRU so remounting a code
// block never highlights twice.

import type { ThemeKind } from "@shared/protocol/messages";
import type { GrammarState, HighlighterCore, LanguageInput, ThemeInput } from "shiki/core";

export interface CodeToken {
  content: string;
  color?: string;
  /** Bit flags from Shiki: 1 italic, 2 bold, 4 underline, 8 strikethrough. */
  fontStyle?: number;
}

export type CodeLines = CodeToken[][];

/** Code larger than this is shown as plain text: highlighting it could block the main thread. */
export const MAX_HIGHLIGHT_CHARS = 60_000;
export const MAX_HIGHLIGHT_LINES = 2_000;
/** Lines tokenized per task: Shiki continues from the previous chunk's grammar state, so no task gets long. */
const CHUNK_LINES = 120;

type Loader<T> = () => Promise<{ default: T }>;

/**
 * One chunk per language. The keys are Shiki's language names. Heavy, rare grammars are left out to keep the
 * webview assets small (design §21); their fences stay plain text.
 */
const LANGUAGES: Record<string, Loader<LanguageInput>> = {
  bash: () => import("shiki/langs/shellscript.mjs"),
  bat: () => import("shiki/langs/batch.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  clojure: () => import("shiki/langs/clojure.mjs"),
  cmake: () => import("shiki/langs/cmake.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  elixir: () => import("shiki/langs/elixir.mjs"),
  erlang: () => import("shiki/langs/erlang.mjs"),
  fsharp: () => import("shiki/langs/fsharp.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  groovy: () => import("shiki/langs/groovy.mjs"),
  haskell: () => import("shiki/langs/haskell.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  latex: () => import("shiki/langs/latex.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  perl: () => import("shiki/langs/perl.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  prisma: () => import("shiki/langs/prisma.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  shellsession: () => import("shiki/langs/shellsession.mjs"),
  solidity: () => import("shiki/langs/solidity.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  terraform: () => import("shiki/langs/terraform.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
};

/** Fence info strings and file extensions → Shiki language names. */
const ALIASES: Record<string, string> = {
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  console: "shellsession",
  "shell-session": "shellsession",
  batch: "bat",
  cmd: "bat",
  h: "c",
  // The C++ grammar (with its embedded GLSL and regex grammars) is an 800 kB chunk; C highlights C++ well enough.
  // Ruby and Julia embed it too, so they stay plain text.
  cpp: "c",
  "c++": "c",
  cc: "c",
  hpp: "c",
  cxx: "c",
  "objective-c": "c",
  objc: "c",
  cs: "csharp",
  "c#": "csharp",
  dockerfile: "docker",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  "f#": "fsharp",
  fs: "fsharp",
  golang: "go",
  gql: "graphql",
  hs: "haskell",
  htm: "html",
  xhtml: "html",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  json5: "jsonc",
  kt: "kotlin",
  kts: "kotlin",
  tex: "latex",
  makefile: "make",
  mk: "make",
  md: "markdown",
  mdx: "markdown",
  pl: "perl",
  ps1: "powershell",
  ps: "powershell",
  pwsh: "powershell",
  protobuf: "proto",
  py: "python",
  python3: "python",
  rs: "rust",
  sol: "solidity",
  tf: "terraform",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  svg: "xml",
  yml: "yaml",
};

/** The Shiki language for a fence's info string (`ts`, `TypeScript`, `js {1,3}`), or null for plain text. */
export function resolveLanguage(info: string | undefined): string | null {
  const word = (info ?? "").trim().split(/[\s{]/, 1)[0]?.toLowerCase() ?? "";
  if (!word) return null;
  const name = ALIASES[word] ?? word;
  return Object.hasOwn(LANGUAGES, name) ? name : null;
}

const THEMES: Record<ThemeKind, { name: string; load: Loader<ThemeInput> }> = {
  dark: { name: "dark-plus", load: () => import("shiki/themes/dark-plus.mjs") },
  light: { name: "light-plus", load: () => import("shiki/themes/light-plus.mjs") },
  hcDark: { name: "github-dark-high-contrast", load: () => import("shiki/themes/github-dark-high-contrast.mjs") },
  hcLight: { name: "github-light-high-contrast", load: () => import("shiki/themes/github-light-high-contrast.mjs") },
};

let core: Promise<HighlighterCore> | null = null;
const languageLoads = new Map<string, Promise<boolean>>();
const themeLoads = new Map<ThemeKind, Promise<boolean>>();

function highlighter(): Promise<HighlighterCore> {
  core ??= Promise.all([import("shiki/core"), import("shiki/engine/javascript")]).then(([shiki, engine]) =>
    shiki.createHighlighterCore({ themes: [], langs: [], engine: engine.createJavaScriptRegexEngine() }),
  );
  return core;
}

function ensureLanguage(h: HighlighterCore, name: string): Promise<boolean> {
  let pending = languageLoads.get(name);
  if (!pending) {
    const load = LANGUAGES[name];
    pending = load
      ? load()
          .then((module) => h.loadLanguage(module.default))
          .then(() => true)
          .catch(() => false)
      : Promise.resolve(false);
    languageLoads.set(name, pending);
  }
  return pending;
}

function ensureTheme(h: HighlighterCore, kind: ThemeKind): Promise<boolean> {
  let pending = themeLoads.get(kind);
  if (!pending) {
    pending = THEMES[kind]
      .load()
      .then((module) => h.loadTheme(module.default))
      .then(() => true)
      .catch(() => false);
    themeLoads.set(kind, pending);
  }
  return pending;
}

/** Yields to the event loop so that the work after it runs in a new task (no long task, design §21). */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The first tokenization of a language compiles its root patterns (≈40 ms for TypeScript in Chromium, measured in
 * the transcript benchmark). Do it once, alone in its own task, on a one-character sample.
 */
const warmed = new Map<string, Promise<void>>();
function warm(h: HighlighterCore, lang: string, theme: ThemeKind): Promise<void> {
  let pending = warmed.get(lang);
  if (!pending) {
    pending = nextTask().then(() => {
      try {
        h.codeToTokens("x", { lang, theme: THEMES[theme].name });
      } catch {
        // The real tokenization reports failures.
      }
    });
    warmed.set(lang, pending);
  }
  return pending;
}

/**
 * Loads and warms a language while its fence is still streaming, so that highlighting the closed fence later only
 * tokenizes. Fire and forget.
 */
export function prepareLanguage(lang: string, theme: ThemeKind): void {
  void (async () => {
    try {
      const h = await highlighter();
      const [langOk, themeOk] = await Promise.all([ensureLanguage(h, lang), ensureTheme(h, theme)]);
      if (langOk && themeOk) await warm(h, lang, theme);
    } catch {
      // Highlighting is optional.
    }
  })();
}

// --- cache -------------------------------------------------------------------------------------

const CACHE_LIMIT = 300;
const cache = new Map<string, CodeLines>();

function cacheKey(code: string, lang: string, theme: ThemeKind): string {
  return `${theme}\u0000${lang}\u0000${code}`;
}

/** Highlighted lines that are already known (no work, no loading), or undefined. */
export function cachedHighlight(code: string, lang: string, theme: ThemeKind): CodeLines | undefined {
  const key = cacheKey(code, lang, theme);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

export function canHighlight(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return false;
  let lines = 1;
  for (let i = code.indexOf("\n"); i >= 0; i = code.indexOf("\n", i + 1)) {
    if (++lines > MAX_HIGHLIGHT_LINES) return false;
  }
  return true;
}

/**
 * Highlights `code` as `lang` (a name from `resolveLanguage`) in the Shiki theme for `theme`. Resolves to null when
 * the language or theme cannot be loaded or the code is too large; the caller keeps the plain text then.
 */
export async function highlightCode(code: string, lang: string, theme: ThemeKind): Promise<CodeLines | null> {
  const known = cachedHighlight(code, lang, theme);
  if (known) return known;
  if (!canHighlight(code)) return null;
  try {
    const h = await highlighter();
    const [langOk, themeOk] = await Promise.all([ensureLanguage(h, lang), ensureTheme(h, theme)]);
    if (!langOk || !themeOk) return null;
    await warm(h, lang, theme);
    const source = code.replace(/\n$/, "").split("\n");
    const lines: CodeLines = [];
    let grammarState: GrammarState | undefined;
    for (let start = 0; start < source.length; start += CHUNK_LINES) {
      if (start > 0) await nextTask();
      const chunk = source.slice(start, start + CHUNK_LINES).join("\n");
      const result = h.codeToTokens(chunk, {
        lang,
        theme: THEMES[theme].name,
        ...(grammarState ? { grammarState } : {}),
      });
      grammarState = result.grammarState;
      for (const line of result.tokens) {
        lines.push(
          line.map((token) => ({
            content: token.content,
            ...(token.color ? { color: token.color } : {}),
            ...(token.fontStyle ? { fontStyle: token.fontStyle } : {}),
          })),
        );
      }
    }
    cache.set(cacheKey(code, lang, theme), lines);
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return lines;
  } catch {
    return null;
  }
}
