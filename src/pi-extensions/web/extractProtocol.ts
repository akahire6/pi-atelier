// The messages between the web extension and its extraction worker (`web-extract.mjs`, extract.entry.ts).
// Kept in its own module: the main bundle must not import extract.entry.ts (that would bundle the parsers).

export const EXTRACT_JOB_MARKER = "pi-atelier.web-extract.v1";

/** `workerData` of an extraction worker. */
export interface ExtractJob {
  marker: typeof EXTRACT_JOB_MARKER;
  html: string;
  url: string;
}

/** The one message a worker posts back. */
export type ExtractReply = { ok: true; title?: string; markdown: string } | { ok: false; message: string };

export function isExtractJob(value: unknown): value is ExtractJob {
  if (typeof value !== "object" || value === null) return false;
  const job = value as Record<string, unknown>;
  return job.marker === EXTRACT_JOB_MARKER && typeof job.html === "string" && typeof job.url === "string";
}

export function isExtractReply(value: unknown): value is ExtractReply {
  if (typeof value !== "object" || value === null) return false;
  const reply = value as Record<string, unknown>;
  if (reply.ok === true) {
    return typeof reply.markdown === "string" && (reply.title === undefined || typeof reply.title === "string");
  }
  return reply.ok === false && typeof reply.message === "string";
}
