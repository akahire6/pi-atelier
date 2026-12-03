// Every notification the extension shows goes through here (security audit 2026-12-03, B-2): VS Code turns
// `[label](command:…)` in a notification into a link that runs a command, and many messages quote text the model,
// an MCP server or another process wrote. The same names and overloads as `vscode.window`; a test keeps the rest of
// src/host from calling `vscode.window.show*Message` or `withProgress` directly.

import { safeNoticeText } from "@shared/noticeText";
import * as vscode from "vscode";

function isOptions(value: unknown): value is vscode.MessageOptions {
  return typeof value === "object" && value !== null && !("title" in value);
}

/** The message, an options object's `detail`, and nothing else: items are button labels. */
function safeArgs(message: string, rest: readonly unknown[]): unknown[] {
  const [first, ...items] = rest;
  if (isOptions(first) && typeof first.detail === "string") {
    return [safeNoticeText(message), { ...first, detail: safeNoticeText(first.detail) }, ...items];
  }
  return [safeNoticeText(message), ...rest];
}

type Show = (...args: unknown[]) => Thenable<unknown>;

export const showInformationMessage = ((message: string, ...rest: unknown[]) =>
  (vscode.window.showInformationMessage as Show)(
    ...safeArgs(message, rest),
  )) as typeof vscode.window.showInformationMessage;

export const showWarningMessage = ((message: string, ...rest: unknown[]) =>
  (vscode.window.showWarningMessage as Show)(...safeArgs(message, rest))) as typeof vscode.window.showWarningMessage;

export const showErrorMessage = ((message: string, ...rest: unknown[]) =>
  (vscode.window.showErrorMessage as Show)(...safeArgs(message, rest))) as typeof vscode.window.showErrorMessage;

/** `vscode.window.withProgress`, with the title and every reported message made safe. */
export function withProgress<R>(
  options: vscode.ProgressOptions,
  task: (
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    token: vscode.CancellationToken,
  ) => Thenable<R>,
): Thenable<R> {
  const safe = options.title === undefined ? options : { ...options, title: safeNoticeText(options.title) };
  return vscode.window.withProgress(safe, (progress, token) =>
    task(
      {
        report: (value) =>
          progress.report(value.message === undefined ? value : { ...value, message: safeNoticeText(value.message) }),
      },
      token,
    ),
  );
}
