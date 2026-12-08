// Pure helpers for the Sessions view: date groups, project groups, which sessions are open in a chat, and the
// search list. No `vscode` import; localized wording is added by the view.

import { cwdKey, sameCwd } from "./sessionLocation";
import type { SessionSummary } from "./sessionSummary";

export const DATE_GROUPS = ["today", "yesterday", "last7", "older"] as const;
export type DateGroup = (typeof DATE_GROUPS)[number];

function startOfDay(now: Date, daysBack: number): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
}

/** Calendar-day group in local time. "Last 7 days" covers the five days before yesterday. */
export function dateGroupOf(time: number, now: Date): DateGroup {
  if (time >= startOfDay(now, 0)) return "today";
  if (time >= startOfDay(now, 1)) return "yesterday";
  if (time >= startOfDay(now, 6)) return "last7";
  return "older";
}

export interface DateBucket {
  group: DateGroup;
  /** Newest first. */
  sessions: SessionSummary[];
}

/** Non-empty date groups, in display order. */
export function groupByDate(sessions: readonly SessionSummary[], now: Date): DateBucket[] {
  const buckets = new Map<DateGroup, SessionSummary[]>();
  for (const session of [...sessions].sort((a, b) => b.updated - a.updated)) {
    const group = dateGroupOf(session.updated, now);
    const list = buckets.get(group);
    if (list) list.push(session);
    else buckets.set(group, [session]);
  }
  return DATE_GROUPS.filter((group) => buckets.has(group)).map((group) => ({
    group,
    sessions: buckets.get(group) as SessionSummary[],
  }));
}

export interface ProjectBucket {
  cwd: string;
  /** Newest first. */
  sessions: SessionSummary[];
}

/**
 * Sessions grouped by working directory (compared like `sameCwd`); the project with the newest session first. One
 * pass over the sorted sessions with a map: thousands of sessions in hundreds of projects stay instant.
 */
export function groupByProject(sessions: readonly SessionSummary[], platform?: NodeJS.Platform): ProjectBucket[] {
  const buckets = new Map<string, ProjectBucket>();
  for (const session of [...sessions].sort((a, b) => b.updated - a.updated)) {
    const key = session.cwd ? cwdKey(session.cwd, platform) : "";
    const bucket = buckets.get(key);
    if (bucket) bucket.sessions.push(session);
    else buckets.set(key, { cwd: session.cwd, sessions: [session] });
  }
  return [...buckets.values()];
}

/** Which group starts expanded: Today, or the first group when there is nothing today. */
export function expandedGroup(buckets: readonly DateBucket[]): DateGroup | undefined {
  return buckets[0]?.group;
}

/** A live chat as the Sessions view needs it. */
export interface OpenChat {
  /** Chat key (ChatSession.key). */
  key: string;
  /** Session file it shows, when known. */
  file: string | undefined;
  /** The agent is working. */
  busy: boolean;
}

export type SessionActivity = "running" | "open" | "closed";

/** Whether a session file is open in a chat, and whether that chat is working. */
export function activityOf(file: string, chats: readonly OpenChat[], platform?: NodeJS.Platform): SessionActivity {
  let open = false;
  for (const chat of chats) {
    if (!chat.file || !sameCwd(chat.file, file, platform)) continue;
    if (chat.busy) return "running";
    open = true;
  }
  return open ? "open" : "closed";
}

/** The chat that shows a session file, if any. */
export function chatOf(file: string, chats: readonly OpenChat[], platform?: NodeJS.Platform): OpenChat | undefined {
  return chats.find((chat) => chat.file !== undefined && sameCwd(chat.file, file, platform));
}

/** A compact signature of the open chats, to tell whether the view must be redrawn. */
export function openChatsSignature(chats: readonly OpenChat[]): string {
  return chats
    .filter((chat) => chat.file)
    .map((chat) => `${chat.file}|${chat.busy ? 1 : 0}`)
    .sort()
    .join("\n");
}

/** Sessions for the search QuickPick: project sessions first, then other projects, newest first in each. */
export function searchList(
  project: readonly SessionSummary[],
  others: readonly SessionSummary[] | undefined,
): { session: SessionSummary; other: boolean }[] {
  const seen = new Set<string>();
  const out: { session: SessionSummary; other: boolean }[] = [];
  for (const [list, other] of [
    [project, false],
    [others ?? [], true],
  ] as const) {
    for (const session of [...list].sort((a, b) => b.updated - a.updated)) {
      if (seen.has(session.file)) continue;
      seen.add(session.file);
      out.push({ session, other });
    }
  }
  return out;
}
