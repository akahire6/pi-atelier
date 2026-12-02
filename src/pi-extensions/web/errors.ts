// Model-facing failures of the web tools. The message is always the fixed English text from the contract
// (`webErrorText`), so the model sees the same sentence for the same problem. Thrown from `execute()`, which
// makes Pi mark the tool result as an error.

import { type WebErrorCode, type WebErrorParams, webErrorText } from "@shared/web";

export class WebToolError extends Error {
  constructor(
    readonly code: WebErrorCode,
    readonly params: WebErrorParams = {},
  ) {
    super(webErrorText(code, params));
    this.name = "WebToolError";
  }
}

export function isWebToolError(value: unknown): value is WebToolError {
  return value instanceof WebToolError;
}

/** True for the error a fetch or timer throws when its signal is aborted. */
export function isAbortError(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    ((value as { name?: unknown }).name === "AbortError" || (value as { code?: unknown }).code === "ABORT_ERR")
  );
}

/** An `Error` that Pi recognizes as a cancelled operation. */
export function abortError(): Error {
  const error = new Error("Operation aborted");
  error.name = "AbortError";
  return error;
}

/** Rejects after `ms` unless `signal` aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
