// Builds the HTML page of a webview (chat or settings). Pure: no `vscode`, no file system.
//
// The page loads the entry script that Vite emitted (resolved through the Vite manifest), carries the
// init payload as JSON in the element `INIT_ELEMENT_ID`, and is locked down by the CSP from
// docs/design/webview.md section 16.

import { INIT_ELEMENT_ID, type InitPayload, serializeInit } from "@shared/protocol/messages";

/** The webview bundles that Vite builds (`rollupOptions.input` in vite.config.mts). */
export type WebviewEntry = "chat" | "settings";

/** Element the React app mounts into. */
export const ROOT_ELEMENT_ID = "root";

/** Location of the Vite manifest, relative to `dist/webview`. */
export const VITE_MANIFEST_PATH = ".vite/manifest.json";

export interface ViteManifestChunk {
  file: string;
  name?: string;
  src?: string;
  isEntry?: boolean;
  css?: string[];
  imports?: string[];
}

export type ViteManifest = Record<string, ViteManifestChunk>;

/** What one entry needs in the page: its script and every stylesheet of the entry and its static imports. */
export interface EntryAssets {
  script: string;
  styles: string[];
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A path inside `dist/webview`: relative, no parent segments, no scheme, no backslashes. */
export function isSafeAssetPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return value.split("/").every((segment) => segment !== ".." && segment !== "");
}

function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string") ? (value as string[]) : undefined;
}

/** Parses the text of `dist/webview/.vite/manifest.json`. `undefined` means the file does not exist. */
export function parseViteManifest(text: string | undefined): Outcome<ViteManifest> {
  if (text === undefined) return { ok: false, reason: `${VITE_MANIFEST_PATH} was not found` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `${VITE_MANIFEST_PATH} is not valid JSON: ${(err as Error).message}` };
  }
  if (!isRecord(raw)) return { ok: false, reason: `${VITE_MANIFEST_PATH} is not an object` };
  const manifest: ViteManifest = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value) || typeof value.file !== "string") continue;
    const css = stringList(value.css);
    const imports = stringList(value.imports);
    if (css === undefined || imports === undefined) continue;
    manifest[key] = {
      file: value.file,
      ...(typeof value.name === "string" ? { name: value.name } : {}),
      ...(typeof value.src === "string" ? { src: value.src } : {}),
      ...(value.isEntry === true ? { isEntry: true } : {}),
      css,
      imports,
    };
  }
  return { ok: true, value: manifest };
}

/**
 * Finds the entry chunk for a bundle and collects its stylesheets, including those of the chunks it imports
 * statically (Vite lists CSS on the chunk that imported it, so a shared chunk's CSS is not on the entry).
 */
export function resolveEntryAssets(manifest: ViteManifest, entry: WebviewEntry): Outcome<EntryAssets> {
  const byName = Object.values(manifest).find((chunk) => chunk.isEntry === true && chunk.name === entry);
  const chunk = byName ?? manifest[`src/webview/${entry}/main.tsx`];
  if (!chunk) return { ok: false, reason: `the Vite manifest has no entry named "${entry}"` };
  if (!isSafeAssetPath(chunk.file))
    return { ok: false, reason: `unsafe script path in the Vite manifest: ${chunk.file}` };

  const styles: string[] = [];
  const seen = new Set<string>();
  const visit = (current: ViteManifestChunk): Outcome<void> => {
    for (const css of current.css ?? []) {
      if (!isSafeAssetPath(css)) return { ok: false, reason: `unsafe stylesheet path in the Vite manifest: ${css}` };
      if (!styles.includes(css)) styles.push(css);
    }
    for (const key of current.imports ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      const imported = manifest[key];
      if (!imported) continue;
      const result = visit(imported);
      if (!result.ok) return result;
    }
    return { ok: true, value: undefined };
  };
  const visited = visit(chunk);
  if (!visited.ok) return visited;
  return { ok: true, value: { script: chunk.file, styles } };
}

/** The Content Security Policy of section 16, exactly. */
export function buildCsp(cspSource: string, nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${cspSource}`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `font-src ${cspSource}`,
    `img-src ${cspSource} data: blob:`,
    // `default-src` does not cover these: no <base> may redirect relative URLs, no form may post anywhere
    // (security audit 2026-12-03, C-8).
    "base-uri 'none'",
    "form-action 'none'",
  ]
    .map((directive) => `${directive};`)
    .join(" ");
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for use in HTML content and in double- or single-quoted attributes. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/** A language tag that is safe to put in `<html lang>`; anything unexpected becomes `en`. */
export function safeLang(locale: string): string {
  return /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(locale) ? locale : "en";
}

export interface WebviewHtmlOptions {
  init: InitPayload;
  assets: EntryAssets;
  /** `webview.cspSource`. */
  cspSource: string;
  /** Fresh random value per render (hex or base64). */
  nonce: string;
  /** Turns a path relative to `dist/webview` into a webview URI string (`webview.asWebviewUri`). */
  assetUri(relativePath: string): string;
  title: string;
}

export function buildWebviewHtml(options: WebviewHtmlOptions): string {
  const { init, assets, cspSource, nonce } = options;
  const attrNonce = escapeHtml(nonce);
  const styles = assets.styles
    .map((css) => `    <link rel="stylesheet" href="${escapeHtml(options.assetUri(css))}">`)
    .join("\n");
  return [
    "<!DOCTYPE html>",
    `<html lang="${escapeHtml(safeLang(init.locale))}">`,
    "  <head>",
    '    <meta charset="UTF-8">',
    `    <meta http-equiv="Content-Security-Policy" content="${escapeHtml(buildCsp(cspSource, nonce))}">`,
    '    <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `    <title>${escapeHtml(options.title)}</title>`,
    ...(styles ? [styles] : []),
    `    <script type="application/json" id="${INIT_ELEMENT_ID}" nonce="${attrNonce}">${serializeInit(init)}</script>`,
    `    <script type="module" nonce="${attrNonce}" src="${escapeHtml(options.assetUri(assets.script))}"></script>`,
    "  </head>",
    "  <body>",
    `    <div id="${ROOT_ELEMENT_ID}"></div>`,
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

export interface ErrorHtmlOptions {
  cspSource: string;
  lang: string;
  title: string;
  /** Localized explanation for the developer. */
  message: string;
  /** Command to run, shown as code. */
  command: string;
  /** Raw technical reason (not localized). */
  detail: string;
}

/** A static page shown when the webview bundle is missing. No scripts. */
export function buildErrorHtml(options: ErrorHtmlOptions): string {
  const csp = `default-src 'none'; style-src ${options.cspSource} 'unsafe-inline';`;
  return [
    "<!DOCTYPE html>",
    `<html lang="${escapeHtml(safeLang(options.lang))}">`,
    "  <head>",
    '    <meta charset="UTF-8">',
    `    <meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`,
    '    <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `    <title>${escapeHtml(options.title)}</title>`,
    "    <style>",
    "      body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size);",
    "             color: var(--vscode-foreground); padding: 12px 16px; line-break: strict; overflow-wrap: anywhere; }",
    "      h1 { font-size: 1.2em; margin: 0 0 8px; }",
    "      code, pre { font-family: var(--vscode-editor-font-family); }",
    "      pre { background: var(--vscode-textCodeBlock-background); padding: 8px; white-space: pre-wrap; }",
    "      .detail { color: var(--vscode-descriptionForeground); }",
    "    </style>",
    "  </head>",
    "  <body>",
    `    <h1>${escapeHtml(options.title)}</h1>`,
    `    <p>${escapeHtml(options.message)}</p>`,
    `    <pre><code>${escapeHtml(options.command)}</code></pre>`,
    `    <p class="detail">${escapeHtml(options.detail)}</p>`,
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}
