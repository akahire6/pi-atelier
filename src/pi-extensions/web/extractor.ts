// Loads the HTML extractor (`extract.entry.ts`, built as `web-extract.mjs` next to `web.mjs`) on first use.
//
// The specifier is computed at run time so that esbuild does not inline the module into the main bundle.
// Under Vitest there is no built file; tests pass `extractHtml` from `./extract.entry` directly.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface Extractor {
  extractHtml(html: string, pageUrl: string): { title?: string; markdown: string };
}

export const EXTRACTOR_FILE = "web-extract.mjs";

let loading: Promise<Extractor> | undefined;

/** The built extractor next to this bundle. Retries after a failed load. */
export function loadBundledExtractor(): Promise<Extractor> {
  loading ??= (async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const specifier = pathToFileURL(path.join(here, EXTRACTOR_FILE)).href;
    const loaded = (await import(specifier)) as Partial<Extractor>;
    if (typeof loaded.extractHtml !== "function") throw new Error(`${EXTRACTOR_FILE} does not export extractHtml`);
    return { extractHtml: loaded.extractHtml };
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
