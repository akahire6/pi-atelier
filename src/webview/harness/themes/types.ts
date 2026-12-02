import type { ThemeKind } from "@shared/protocol/messages";

export interface HarnessTheme {
  id: string;
  label: string;
  kind: ThemeKind;
  /** VS Code color ids (`editor.background`) to values. Applied as `--vscode-editor-background`. */
  colors: Record<string, string>;
}
