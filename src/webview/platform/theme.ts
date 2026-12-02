// Theme kind and reduced motion, observed from the classes VS Code puts on <body>:
//   vscode-light | vscode-dark | vscode-high-contrast | vscode-high-contrast-light (+ vscode-high-contrast)
//   vscode-reduce-motion
// Colors themselves are CSS variables (`--vscode-*`) mapped to `--pia-*` tokens in ui/tokens.css; code reads the
// kind only for things CSS cannot do (Shiki theme choice, smooth scrolling).

import type { ThemeKind } from "@shared/protocol/messages";

/** The theme kind from body classes, or null when VS Code has not set one (outside a webview). */
export function themeKindFromClasses(classes: DOMTokenList | readonly string[]): ThemeKind | null {
  const has = (name: string) => ("contains" in classes ? classes.contains(name) : classes.includes(name));
  // High contrast light carries both high-contrast classes, so test it first.
  if (has("vscode-high-contrast-light")) return "hcLight";
  if (has("vscode-high-contrast")) return "hcDark";
  if (has("vscode-light")) return "light";
  if (has("vscode-dark")) return "dark";
  return null;
}

/** The body classes VS Code would set for a theme kind (used by the harness to imitate a webview). */
export function bodyClassesFor(kind: ThemeKind): string[] {
  switch (kind) {
    case "light":
      return ["vscode-light"];
    case "dark":
      return ["vscode-dark"];
    case "hcDark":
      return ["vscode-high-contrast"];
    case "hcLight":
      return ["vscode-high-contrast", "vscode-high-contrast-light"];
  }
}

export const THEME_BODY_CLASSES = ["vscode-light", "vscode-dark", "vscode-high-contrast", "vscode-high-contrast-light"];

export function isHighContrast(kind: ThemeKind): boolean {
  return kind === "hcDark" || kind === "hcLight";
}

export function isDarkTheme(kind: ThemeKind): boolean {
  return kind === "dark" || kind === "hcDark";
}

export interface ThemeObservation {
  kind: ThemeKind | null;
  reducedMotion: boolean;
}

function observe(body: HTMLElement, media: MediaQueryList | null): ThemeObservation {
  return {
    kind: themeKindFromClasses(body.classList),
    reducedMotion: body.classList.contains("vscode-reduce-motion") || media?.matches === true,
  };
}

/** Calls `onChange` now and whenever the body classes or the OS motion preference change. */
export function observeTheme(onChange: (observation: ThemeObservation) => void, doc: Document = document): () => void {
  const body = doc.body;
  const media = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  const notify = () => onChange(observe(body, media));
  const observer = new MutationObserver(notify);
  observer.observe(body, { attributes: true, attributeFilter: ["class"] });
  media?.addEventListener?.("change", notify);
  notify();
  return () => {
    observer.disconnect();
    media?.removeEventListener?.("change", notify);
  };
}
