// The four theme variable sets of the harness, applied the way VS Code does it: CSS variables in the `style`
// attribute of the target element (VS Code uses <html>), plus the theme classes on <body>.

import type { ThemeKind } from "@shared/protocol/messages";
import { bodyClassesFor, THEME_BODY_CLASSES } from "../../platform/theme";
import { darkPlus } from "./darkPlus";
import { hcDark } from "./hcDark";
import { hcLight } from "./hcLight";
import { lightPlus } from "./lightPlus";
import type { HarnessTheme } from "./types";

export type { HarnessTheme } from "./types";

export const THEMES: Record<ThemeKind, HarnessTheme> = {
  dark: darkPlus,
  light: lightPlus,
  hcDark,
  hcLight,
};

/** Fonts VS Code injects on macOS (other platforms differ only in the family names). */
const FONT_VARS: Record<string, string> = {
  "--vscode-font-family": '-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", "Hiragino Sans", sans-serif',
  "--vscode-font-weight": "normal",
  "--vscode-font-size": "13px",
  "--vscode-editor-font-family": 'Menlo, Monaco, "Courier New", monospace',
  "--vscode-editor-font-weight": "normal",
  "--vscode-editor-font-size": "12px",
};

export function themeVariables(theme: HarnessTheme): Record<string, string> {
  const vars: Record<string, string> = { ...FONT_VARS };
  for (const [id, value] of Object.entries(theme.colors)) vars[`--vscode-${id.replace(/\./g, "-")}`] = value;
  return vars;
}

const applied = new WeakMap<HTMLElement, string[]>();

/** Sets the theme's variables on `target` (removing those of the previous theme) and, optionally, body classes. */
export function applyTheme(kind: ThemeKind, target: HTMLElement, body: HTMLElement | null): void {
  for (const name of applied.get(target) ?? []) target.style.removeProperty(name);
  const vars = themeVariables(THEMES[kind]);
  for (const [name, value] of Object.entries(vars)) target.style.setProperty(name, value);
  applied.set(target, Object.keys(vars));
  if (body) {
    body.classList.remove(...THEME_BODY_CLASSES);
    body.classList.add(...bodyClassesFor(kind));
    body.dataset.vscodeThemeKind = bodyClassesFor(kind).at(-1) ?? "vscode-dark";
    body.dataset.vscodeThemeName = THEMES[kind].label;
  }
}
