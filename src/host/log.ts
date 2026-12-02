// The extension's Logger, backed by a log output channel ("Pi Atelier" in the Output view).
// The channel's level follows "Developer: Set Log Level…", so debug lines cost nothing unless enabled.

import { PRODUCT_NAME } from "@shared/identity";
import * as vscode from "vscode";
import type { Logger } from "./ports";

export interface ExtensionLog extends Logger, vscode.Disposable {
  readonly channel: vscode.LogOutputChannel;
  show(): void;
}

export function createLogger(): ExtensionLog {
  const channel = vscode.window.createOutputChannel(PRODUCT_NAME, { log: true });
  return {
    channel,
    debug: (message, ...data) => channel.debug(message, ...data),
    info: (message, ...data) => channel.info(message, ...data),
    warn: (message, ...data) => channel.warn(message, ...data),
    error: (message, ...data) => channel.error(message, ...data),
    show: () => channel.show(true),
    dispose: () => channel.dispose(),
  };
}
