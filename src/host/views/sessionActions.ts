// What the session views do to sessions and chats, without `vscode`:
//   - rename a session: through the chat that has it open (`/name`), or through a short-lived Pi started on the
//     file (`--session <file>`, `set_session_name`, stop). The session file is never written here.
//   - the intents the Session tree sends to the focused chat, and how their failures are classified.
//   - which chats are open, from the chat registry.

import type { EntryId } from "@shared/protocol/common";
import type { Intent, ReplyError, SummarizeMode } from "@shared/protocol/intents";
import {
  type ChatSession,
  type IntentResult,
  type Logger,
  PiLaunchError,
  type PiLauncher,
  type PiLaunchOptions,
} from "../ports";
import { rowIdForEntry } from "../session/entries";
import type { OpenChat } from "./sessionGroups";
import { sameCwd } from "./sessionLocation";

// ---------------------------------------------------------------------------------------------------------
// Open chats
// ---------------------------------------------------------------------------------------------------------

/** The part of ChatRegistry the views read. */
export interface ChatSource {
  sessions(): ChatSession[];
  record(key: string): { sessionFile?: string } | undefined;
}

/** The session file a chat shows: from its snapshot, else from its registry record (a chat that is still cold). */
export function chatFile(source: ChatSource, session: ChatSession): string | undefined {
  let file: string | undefined;
  try {
    file = session.snapshot().session?.file;
  } catch {
    file = undefined;
  }
  return file ?? source.record(session.key)?.sessionFile;
}

export function listOpenChats(source: ChatSource): OpenChat[] {
  return source.sessions().map((session) => {
    let busy = false;
    try {
      busy = session.busy;
    } catch {
      busy = false;
    }
    return { key: session.key, file: chatFile(source, session), busy };
  });
}

/** The live chat that shows `file`. */
export function findChatFor(source: ChatSource, file: string): ChatSession | undefined {
  return source.sessions().find((session) => {
    const shown = chatFile(source, session);
    return shown !== undefined && sameCwd(shown, file);
  });
}

// ---------------------------------------------------------------------------------------------------------
// Rename
// ---------------------------------------------------------------------------------------------------------

/**
 * Flags for the short-lived rename process: load nothing that is not needed to open the session file.
 * `--no-extensions` is dropped on a retry when Pi finds no model without them (a provider from an extension).
 */
export const RENAME_PI_ARGS = [
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-tools",
  "--offline",
] as const;

export interface RenameTarget {
  file: string;
  /** Working directory from the session header (Pi refuses a session whose cwd no longer exists). */
  cwd: string;
  name: string;
}

/** Pi's own rule: a session name is one trimmed line. */
export function normalizeSessionName(name: string): string {
  return name.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Starts Pi on the session file, sets the name, and stops it. Rejects with the launch or command error.
 * Never used for a session that is open in a chat (two processes must not share a session file).
 */
export async function renameWithPi(
  launcher: PiLauncher,
  target: RenameTarget,
  options: { timeoutMs?: number; logger?: Logger } = {},
): Promise<void> {
  const name = normalizeSessionName(target.name);
  if (!name) throw new Error("The session name is empty");
  const base: PiLaunchOptions = {
    cwd: target.cwd,
    sessionFile: target.file,
    extensions: [],
    trust: "noApprove",
  };
  let connection: Awaited<ReturnType<PiLauncher["launch"]>>;
  try {
    connection = await launcher.launch({ ...base, extraArgs: [...RENAME_PI_ARGS] });
  } catch (err) {
    if (!(err instanceof PiLaunchError) || !err.noModel) throw err;
    options.logger?.info("rename: Pi found no model without its extensions; trying again with them");
    connection = await launcher.launch({
      ...base,
      extraArgs: RENAME_PI_ARGS.filter((arg) => arg !== "--no-extensions"),
    });
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  try {
    const state = await connection.request("get_state", {}, { timeoutMs });
    if (state.sessionFile && !sameCwd(state.sessionFile, target.file)) {
      throw new Error(`Pi opened ${state.sessionFile} instead of ${target.file}`);
    }
    await connection.request("set_session_name", { name }, { timeoutMs });
  } finally {
    await connection.dispose();
  }
}

export type RenameOutcome =
  | { ok: true; via: "chat" | "process" }
  | { ok: false; via: "chat"; error: ReplyError }
  | { ok: false; via: "process"; error: Error };

/** Renames through the chat that has the session open, else through a short-lived Pi. */
export async function renameSession(
  deps: { source: ChatSource; launcher: PiLauncher; logger?: Logger; timeoutMs?: number },
  target: RenameTarget,
): Promise<RenameOutcome> {
  const name = normalizeSessionName(target.name);
  const chat = findChatFor(deps.source, target.file);
  if (chat) {
    const result = await safeIntent(chat, { kind: "slash.run", name: "name", args: name });
    return result.ok ? { ok: true, via: "chat" } : { ok: false, via: "chat", error: result.error };
  }
  try {
    await renameWithPi(deps.launcher, { ...target, name }, { ...deps });
    return { ok: true, via: "process" };
  } catch (err) {
    return { ok: false, via: "process", error: err instanceof Error ? err : new Error(String(err)) };
  }
}

// ---------------------------------------------------------------------------------------------------------
// Tree intents
// ---------------------------------------------------------------------------------------------------------

/** A custom summary without instructions is an ordinary summary. */
export function navigateIntent(
  entryId: EntryId,
  summarize: SummarizeMode,
  instructions?: string,
): Extract<Intent, { kind: "tree.navigate" }> {
  const text = instructions?.trim();
  if (summarize === "custom" && !text) return { kind: "tree.navigate", entryId, summarize: "auto" };
  return { kind: "tree.navigate", entryId, summarize, ...(summarize === "custom" ? { instructions: text } : {}) };
}

/**
 * `label.set` and `fork` address a transcript row, not an entry. The chat's loaded row for the entry is used
 * (a streamed row keeps its own id after it learns its entry); otherwise the id rows read from a file get.
 */
export function rowIdOf(session: ChatSession | undefined, entryId: EntryId): string {
  try {
    const row = session?.snapshot().rows.find((candidate) => candidate.entryId === entryId);
    if (row) return row.id;
  } catch {
    // No snapshot: fall back to the derived id.
  }
  return rowIdForEntry(entryId);
}

export function labelIntent(
  entryId: EntryId,
  label: string | undefined,
  session?: ChatSession,
): Extract<Intent, { kind: "label.set" }> {
  const text = label?.trim();
  return { kind: "label.set", rowId: rowIdOf(session, entryId), label: text ? text : null };
}

export function forkIntent(entryId: EntryId, session?: ChatSession): Extract<Intent, { kind: "fork" }> {
  return { kind: "fork", rowId: rowIdOf(session, entryId) };
}

/** Runs an intent; never rejects. */
export async function safeIntent(session: ChatSession, intent: Intent): Promise<IntentResult> {
  try {
    return await session.handleIntent(intent);
  } catch (err) {
    return { ok: false, error: { code: "failed", message: err instanceof Error ? err.message : String(err) } };
  }
}

/** The session answers intents of later waves with "… is not available yet". */
export function isNotAvailableYet(error: ReplyError): boolean {
  return /\bnot available yet\b/i.test(error.message);
}

export type IntentOutcome = "done" | "cancelled" | "notAvailable" | "notInChat" | "failed";

/**
 * `notInChat`: the chat has no row for the entry (it is on another branch, not loaded, or not a message row);
 * row-addressed intents cannot reach it.
 */
export function classifyIntent(result: IntentResult): IntentOutcome {
  if (result.ok) {
    const data = result.data as { cancelled?: unknown } | null;
    return data && data.cancelled === true ? "cancelled" : "done";
  }
  if (isNotAvailableYet(result.error)) return "notAvailable";
  return result.error.code === "notFound" ? "notInChat" : "failed";
}
