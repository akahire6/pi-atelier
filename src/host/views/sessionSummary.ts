// What the Sessions view shows about one session file, accumulated record by record so that a file can be read
// incrementally (only the appended lines). Mirrors Pi's `buildSessionInfo` (core/session-manager.js): the latest
// `session_info` name (an empty name clears it), the first user message, the number of `message` entries, and the
// last activity time (the newest user/assistant message, else the header time, else the file's mtime).
// No `vscode` import.

import { isSessionEntryLike, isSessionHeader, type SessionEntry, type SessionHeader } from "@shared/protocol/pi-rpc";

/** Longest first message kept (it is shown on one line and searched). */
export const FIRST_MESSAGE_CHARS = 400;

export interface SessionSummary {
  /** Absolute path of the session file. */
  file: string;
  /** Session id from the header. */
  id: string;
  /** Working directory from the header. */
  cwd: string;
  /** Header version (3 is current; older files are migrated by Pi when it opens them). */
  version?: number;
  /** Display name set with `/name` or `set_session_name`. */
  name?: string;
  /** Text of the first user message (truncated, whitespace kept). */
  firstMessage?: string;
  /** Header timestamp (ms). */
  created: number;
  /** Last activity (ms). */
  updated: number;
  /** Number of `message` entries, as Pi's session picker counts them. */
  messageCount: number;
  /** Session this one was forked or cloned from. */
  parentSession?: string;
}

export interface SummaryAccumulator {
  header: SessionHeader | undefined;
  /** The first record was not a session header: this is not a session file. */
  notSession: boolean;
  name: string | undefined;
  firstMessage: string | undefined;
  messageCount: number;
  lastActivity: number | undefined;
  /** Id of the last entry in the file (Pi's leaf after a load). */
  lastEntryId: string | undefined;
}

export function createAccumulator(): SummaryAccumulator {
  return {
    header: undefined,
    notSession: false,
    name: undefined,
    firstMessage: undefined,
    messageCount: 0,
    lastActivity: undefined,
    lastEntryId: undefined,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Pi's `extractTextContent`: a string, or the text blocks joined with spaces. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => isObject(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => (block as { text: string }).text)
    .join(" ");
}

function activityTime(entry: SessionEntry & { message?: unknown }): number | undefined {
  const message = entry.message;
  if (!isObject(message) || typeof message.role !== "string" || !("content" in message)) return undefined;
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  if (typeof message.timestamp === "number") return message.timestamp;
  const parsed = Date.parse(entry.timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Folds one parsed line into the accumulator. */
export function accumulate(acc: SummaryAccumulator, record: unknown): void {
  if (acc.notSession) return;
  if (!acc.header) {
    if (isSessionHeader(record)) acc.header = record;
    else acc.notSession = true;
    return;
  }
  if (!isSessionEntryLike(record)) return;
  acc.lastEntryId = record.id;
  if (record.type === "session_info") {
    const name = (record as { name?: unknown }).name;
    acc.name = typeof name === "string" && name.trim() ? name.trim() : undefined;
    return;
  }
  if (record.type !== "message") return;
  acc.messageCount++;
  const entry = record as SessionEntry & { message?: unknown };
  const time = activityTime(entry);
  if (time !== undefined) acc.lastActivity = Math.max(acc.lastActivity ?? 0, time);
  const message = entry.message;
  if (acc.firstMessage === undefined && isObject(message) && message.role === "user") {
    const text = messageText(message.content);
    if (text) acc.firstMessage = text.slice(0, FIRST_MESSAGE_CHARS);
  }
}

/** The summary of an accumulated file, or undefined when it is not a session file. */
export function summarize(file: string, acc: SummaryAccumulator, mtimeMs: number): SessionSummary | undefined {
  const header = acc.header;
  if (!header || acc.notSession) return undefined;
  const headerTime = Date.parse(header.timestamp);
  const created = Number.isNaN(headerTime) ? mtimeMs : headerTime;
  const updated = acc.lastActivity && acc.lastActivity > 0 ? acc.lastActivity : created;
  return {
    file,
    id: header.id,
    cwd: header.cwd,
    ...(typeof header.version === "number" ? { version: header.version } : {}),
    ...(acc.name !== undefined ? { name: acc.name } : {}),
    ...(acc.firstMessage !== undefined ? { firstMessage: acc.firstMessage } : {}),
    created,
    updated,
    messageCount: acc.messageCount,
    ...(typeof header.parentSession === "string" && header.parentSession
      ? { parentSession: header.parentSession }
      : {}),
  };
}

/** One line of text for a session: its name, else its first message (whitespace collapsed). */
export function sessionTitle(
  summary: Pick<SessionSummary, "name" | "firstMessage">,
  maxChars = 80,
): string | undefined {
  const raw = summary.name ?? summary.firstMessage;
  if (!raw) return undefined;
  const line = raw.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}
