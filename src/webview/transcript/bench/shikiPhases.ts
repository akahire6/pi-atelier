// Times the phases of Shiki's first highlight in separate tasks (bench only): core + engine, theme, language module,
// first tokenization (pattern compilation), second tokenization.

const CODE =
  "export async function refreshToken(): Promise<string> {\n  const cached = getToken();\n  if (!isExpiring(cached)) return cached;\n  const t = await refresh(); // network\n  cache.set(t);\n  return t;\n}\n";

const task = () => new Promise((resolve) => setTimeout(resolve, 0));

export async function shikiPhases(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  let t = performance.now();
  const lap = (name: string) => {
    const now = performance.now();
    out[name] = +(now - t).toFixed(1);
    t = now;
  };
  const [shiki, engine] = await Promise.all([import("shiki/core"), import("shiki/engine/javascript")]);
  lap("importCore");
  await task();
  t = performance.now();
  const h = await shiki.createHighlighterCore({ themes: [], langs: [], engine: engine.createJavaScriptRegexEngine() });
  lap("createCore");
  await task();
  t = performance.now();
  const theme = await import("shiki/themes/dark-plus.mjs");
  lap("importTheme");
  await h.loadTheme(theme.default);
  lap("loadTheme");
  await task();
  t = performance.now();
  const lang = await import("shiki/langs/typescript.mjs");
  lap("importLanguage");
  await task();
  t = performance.now();
  await h.loadLanguage(lang.default);
  lap("loadLanguage");
  await task();
  t = performance.now();
  h.codeToTokens("x", { lang: "typescript", theme: "dark-plus" });
  lap("tokenizeTiny");
  await task();
  t = performance.now();
  h.codeToTokens(CODE, { lang: "typescript", theme: "dark-plus" });
  lap("tokenizeFirst");
  await task();
  t = performance.now();
  h.codeToTokens(CODE.replace("refresh", "renew"), { lang: "typescript", theme: "dark-plus" });
  lap("tokenizeSecond");
  return out;
}
