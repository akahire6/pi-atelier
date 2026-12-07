// Renders a webview bundle into a VS Code webview: options, CSP, init payload, assets from the Vite manifest.
// Thin adapter over ./html.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { PRODUCT_NAME } from "@shared/identity";
import type { InitPayload, ThemeKind } from "@shared/protocol/messages";
import { UI_SCHEMA } from "@shared/protocol/viewmodel";
import * as vscode from "vscode";
import type { Logger } from "../ports";
import { platformOf, themeKindOf } from "./helpers";
import {
  buildErrorHtml,
  buildWebviewHtml,
  parseViteManifest,
  resolveEntryAssets,
  VITE_MANIFEST_PATH,
  type WebviewEntry,
} from "./html";
import type { UiState } from "./link";

export interface WebviewEnvironment {
  extensionUri: vscode.Uri;
  extensionVersion: string;
  logger: Logger;
  readUi(): UiState;
}

/** `dist/webview`: the only folder a webview may load from. */
export function webviewRoot(extensionUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(extensionUri, "dist", "webview");
}

export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return { enableScripts: true, enableCommandUris: false, localResourceRoots: [webviewRoot(extensionUri)] };
}

export function currentTheme(): ThemeKind {
  return themeKindOf(vscode.window.activeColorTheme.kind);
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Sets the webview's HTML for `entry` and returns the settings and theme embedded in it. */
export function renderWebview(
  webview: vscode.Webview,
  env: WebviewEnvironment,
  entry: WebviewEntry,
  location: InitPayload["location"],
  options: { incognito?: boolean } = {},
): UiState {
  const ui = env.readUi();
  const root = webviewRoot(env.extensionUri);
  const manifest = parseViteManifest(readText(vscode.Uri.joinPath(root, VITE_MANIFEST_PATH).fsPath));
  const assets = manifest.ok ? resolveEntryAssets(manifest.value, entry) : manifest;
  if (!assets.ok) {
    env.logger.error(`cannot load the ${entry} webview: ${assets.reason}`);
    webview.html = buildErrorHtml({
      cspSource: webview.cspSource,
      lang: vscode.env.language,
      title: vscode.l10n.t("The Pi Atelier webview has not been built"),
      message: vscode.l10n.t(
        "The extension could not find its user interface files in dist/webview. If you are developing Pi Atelier, build them and reload the window:",
      ),
      command: "npm run build:webview",
      detail: assets.reason,
    });
    return ui;
  }
  const init: InitPayload = {
    schema: UI_SCHEMA,
    view: entry,
    location,
    ...(options.incognito ? { incognito: true } : {}),
    locale: vscode.env.language,
    l10n: vscode.l10n.bundle ?? null,
    config: ui.config,
    theme: ui.theme,
    platform: platformOf(process.platform),
    productName: PRODUCT_NAME,
    extensionVersion: env.extensionVersion,
  };
  webview.html = buildWebviewHtml({
    init,
    assets: assets.value,
    cspSource: webview.cspSource,
    nonce: randomBytes(16).toString("hex"),
    assetUri: (relativePath) => webview.asWebviewUri(vscode.Uri.joinPath(root, ...relativePath.split("/"))).toString(),
    title: PRODUCT_NAME,
  });
  return ui;
}
