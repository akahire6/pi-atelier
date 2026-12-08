// Small pure helpers used by the VS Code adapters. No `vscode` import.

import { isPrivateHost } from "@shared/approval";
import type { Platform, ThemeKind } from "@shared/protocol/messages";

/** Maps `vscode.ColorThemeKind` (Light 1, Dark 2, HighContrast 3, HighContrastLight 4). */
export function themeKindOf(kind: number): ThemeKind {
  switch (kind) {
    case 1:
      return "light";
    case 3:
      return "hcDark";
    case 4:
      return "hcLight";
    default:
      return "dark";
  }
}

export function platformOf(nodePlatform: string): Platform {
  if (nodePlatform === "darwin") return "mac";
  if (nodePlatform === "win32") return "windows";
  return "linux";
}

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Only http, https and mailto links leave VS Code. Everything else (file:, command:, vscode:, javascript:…) is refused. */
export function isAllowedExternalLink(url: string): boolean {
  if (url.length === 0 || url.length > 8_192) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol)) return false;
  if (parsed.protocol !== "mailto:" && parsed.hostname.length === 0) return false;
  return true;
}

/**
 * An http(s) link to this computer or the local network (`localhost`, `127.0.0.1`, `192.168.x.x`, `printer.local`,
 * a single-label name…), judged from the name. Opening one sends a request to whatever service runs there, so the
 * host asks first (audit 2026-12-08, I-6). `new URL` already turned other IPv4 spellings (`0x7f.1`) into dotted form.
 */
export function isLocalNetworkLink(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return isPrivateHost(parsed.hostname);
}

/** The element after `current` in `list`, wrapping around; the first element when `current` is not in it. */
export function nextInCycle<T>(list: readonly T[], current: T): T | undefined {
  if (list.length === 0) return undefined;
  const index = list.indexOf(current);
  return list[(index + 1) % list.length];
}

export type ShellKind = "posix" | "powershell" | "cmd";

/** Guesses the quoting rules of the terminal's shell from its executable path. */
export function shellKindOf(shellPath: string, nodePlatform: string): ShellKind {
  const name = shellPath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (name.startsWith("pwsh") || name.startsWith("powershell")) return "powershell";
  if (name === "cmd.exe" || name === "cmd") return "cmd";
  if (name.length === 0) return nodePlatform === "win32" ? "powershell" : "posix";
  return "posix";
}

/** Left unquoted in every shell (no `,` for PowerShell arrays, no `%` for cmd variables, no `@` for splatting). */
const PLAIN_ARG = /^[A-Za-z0-9_:./-]+$/;

export function quoteShellArg(arg: string, shell: ShellKind): string {
  if (PLAIN_ARG.test(arg)) return arg;
  switch (shell) {
    case "posix":
      return `'${arg.replace(/'/g, `'\\''`)}'`;
    case "powershell":
      // PowerShell ends a single-quoted string at ' and at the typographic quotes U+2018 to U+201B as well; each is
      // doubled to stay literal (security audit 2026-12-03, C-4: a folder named `x’; calc; ’` ran a command).
      return `'${arg.replace(/['\u2018-\u201B]/g, (q) => q + q)}'`;
    case "cmd":
      // cmd.exe has no escape for a double quote inside quotes; paths cannot contain one anyway.
      return `"${arg.replace(/"/g, "")}"`;
  }
}

/**
 * The command line that continues a session in Pi's terminal UI: `pi --session <file>`.
 * `program` is the located Pi executable, or `pi` when it is a script or unknown.
 */
export function buildPiTerminalCommand(program: string, sessionFile: string | undefined, shell: ShellKind): string {
  const exe = quoteShellArg(program, shell);
  const head = shell === "powershell" && exe !== program ? `& ${exe}` : exe;
  return sessionFile ? `${head} --session ${quoteShellArg(sessionFile, shell)}` : head;
}

/** The executable to type in a terminal: the located path when it is a native executable, otherwise `pi`. */
export function terminalProgram(locatedPath: string | undefined): string {
  if (!locatedPath || /\.(c|m)?js$/i.test(locatedPath)) return "pi";
  return locatedPath;
}
