// Notices the host adds (interrupted, bridge missing, mode changes, rewound…) have no session entry, so a rebuild
// from Pi's entries (restart, navigation, a failed reconciliation) cannot recreate them. They are carried over into
// the rebuilt rows, each after the entry it followed, so a reload keeps their place (correctness review F13).

import type { EntryId } from "@shared/protocol/common";
import type { SessionEntry } from "@shared/protocol/pi-rpc";
import type { RowVM } from "@shared/protocol/viewmodel";

/** A notice row the host added. Model and thinking notices get their entry later and are rebuilt from it. */
export function isHostNotice(row: RowVM): boolean {
  return (
    row.kind === "notice" && row.entryId === undefined && row.code !== "modelChanged" && row.code !== "thinkingChanged"
  );
}

/**
 * Puts the host notices of `previous` into `rows` (a fresh build), each right after the row of the entry it followed.
 * A row that was still live (no entry id yet) is recognized by its message time, as reconciliation does. A notice
 * whose entry is not among `rows` (another branch, an older page) is dropped. A notice that came before every entry
 * goes first, when `rows` start at the beginning of the session.
 */
export function carryNotices(
  previous: readonly RowVM[],
  rows: readonly RowVM[],
  entries: readonly SessionEntry[],
  startsAtBeginning: boolean,
): RowVM[] {
  const byMessage = new Map<string, EntryId>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = (entry as { message?: { role?: unknown; timestamp?: unknown } }).message;
    if (typeof message?.timestamp === "number") byMessage.set(`${String(message.role)}:${message.timestamp}`, entry.id);
  }
  const entryOf = (row: RowVM): EntryId | undefined => {
    if (row.entryId !== undefined) return row.entryId;
    if ((row.kind === "user" || row.kind === "assistant") && row.ts !== undefined) {
      return byMessage.get(`${row.kind}:${row.ts}`);
    }
    return undefined;
  };

  const first: RowVM[] = [];
  const after = new Map<EntryId, RowVM[]>();
  let anchor: EntryId | undefined;
  for (const row of previous) {
    if (isHostNotice(row)) {
      if (anchor === undefined) first.push(row);
      else after.set(anchor, [...(after.get(anchor) ?? []), row]);
      continue;
    }
    anchor = entryOf(row) ?? anchor;
  }
  if (first.length === 0 && after.size === 0) return [...rows];

  const out: RowVM[] = startsAtBeginning ? [...first] : [];
  for (const row of rows) {
    out.push(row);
    const notices = row.entryId === undefined ? undefined : after.get(row.entryId);
    if (notices) out.push(...notices);
  }
  return out;
}
