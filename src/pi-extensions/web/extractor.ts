// Runs the HTML extractor (`extract.entry.ts`, built as `web-extract.mjs` next to `web.mjs`) in a
// `worker_threads` Worker, one per page. A page whose markup makes the parsers slow cannot freeze Pi: the
// worker is terminated when the time limit passes or the tool call is aborted. Starting a worker and loading
// the bundle takes about 20 ms.
//
// The worker file is loaded by Node itself, not by Pi's extension loader: `web-extract.mjs` is self-contained
// (esbuild bundles linkedom, Readability and Turndown into it; it imports only `node:` modules). Its stdout and
// stderr are captured and dropped, so nothing it prints can reach Pi's RPC stream on stdout.
// Under Vitest there is no built file; tests pass `extractHtml` from `./extract.entry` directly, or point
// `runExtractionWorker` at a script of their own.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { WEB_LIMITS } from "@shared/web";
import { abortError, WebToolError } from "./errors";
import { EXTRACT_JOB_MARKER, type ExtractJob, isExtractReply } from "./extractProtocol";

export interface Extractor {
  extractHtml(
    html: string,
    pageUrl: string,
    signal?: AbortSignal,
  ): { title?: string; markdown: string } | Promise<{ title?: string; markdown: string }>;
}

export const EXTRACTOR_FILE = "web-extract.mjs";

/** Same as `MAX_EXTRACT_HTML_CHARS` in extract.entry.ts: a larger page is cut before it is copied to the worker. */
const MAX_WORKER_INPUT_CHARS = 2_000_000;

export interface WorkerRunOptions {
  signal?: AbortSignal;
  /** Default `WEB_LIMITS.fetchTimeoutMs`; the `timeout` error names that limit. */
  timeoutMs?: number;
  /** Heap limit of the worker. Default 1024 MB. */
  maxHeapMb?: number;
}

/**
 * Extracts `html` in a new worker running `script`. Rejects with `WebToolError("timeout")` after the time limit,
 * with an `AbortError` when `signal` aborts, and with a plain `Error` when the worker fails; the worker is
 * terminated in every case.
 */
export function runExtractionWorker(
  script: URL,
  html: string,
  pageUrl: string,
  options: WorkerRunOptions = {},
): Promise<{ title?: string; markdown: string }> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const job: ExtractJob = {
      marker: EXTRACT_JOB_MARKER,
      html: html.length > MAX_WORKER_INPUT_CHARS ? html.slice(0, MAX_WORKER_INPUT_CHARS) : html,
      url: pageUrl,
    };
    let worker: Worker;
    try {
      worker = new Worker(script, {
        workerData: job,
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: options.maxHeapMb ?? 1024 },
      });
    } catch (error) {
      reject(
        new Error(`could not start the page extractor: ${error instanceof Error ? error.message : String(error)}`),
      );
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();

    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => undefined);
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new WebToolError("timeout"))),
      options.timeoutMs ?? WEB_LIMITS.fetchTimeoutMs,
    );
    const onAbort = () => finish(() => reject(abortError()));
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.once("message", (reply: unknown) =>
      finish(() => {
        if (!isExtractReply(reply)) reject(new Error("the page extractor sent an unexpected reply"));
        else if (!reply.ok) reject(new Error(`could not extract the page text: ${reply.message}`));
        else resolve({ markdown: reply.markdown, ...(reply.title ? { title: reply.title } : {}) });
      }),
    );
    worker.once("error", (error) =>
      finish(() => reject(new Error(`could not extract the page text: ${error.message}`))),
    );
    worker.once("exit", (code) => finish(() => reject(new Error(`the page extractor stopped (exit code ${code})`))));
  });
}

/** The built extractor next to this bundle, run in a worker for each page. */
export function loadBundledExtractor(): Promise<Extractor> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = pathToFileURL(path.join(here, EXTRACTOR_FILE));
  return Promise.resolve({
    extractHtml: (html, pageUrl, signal) => runExtractionWorker(script, html, pageUrl, signal ? { signal } : {}),
  });
}
