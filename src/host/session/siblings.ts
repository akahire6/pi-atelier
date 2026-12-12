// Branch pagers: which user messages are alternatives of each other.
//
// Two user messages are siblings when they follow the same message: their nearest ancestor of type `message`
// (any role but `system`) is the same entry, or neither has one. Entries that are not messages (model and
// thinking-level changes, labels, branch summaries, compactions, custom entries) are skipped, and so are system
// prompt records: Pi writes one whenever the prompt changes, and since Pi 1.9.1 the prompt names the model, so a
// model change made between a rewind and the resend adds one. Skipping them keeps that branch visible. Siblings are
// ordered by time, like Pi's own tree.

import type { EntryId } from "@shared/protocol/common";
import type { SessionEntry } from "@shared/protocol/pi-rpc";

export interface SiblingInfo {
  /** 1-based position among the siblings. */
  index: number;
  count: number;
  /** Every sibling, in order (including this one). */
  group: readonly EntryId[];
}

function messageRole(entry: SessionEntry): unknown {
  return entry.type === "message" ? (entry as { message?: { role?: unknown } }).message?.role : undefined;
}

function isUserMessage(entry: SessionEntry): boolean {
  return messageRole(entry) === "user";
}

/** A message a user message can follow: any message except a system prompt record. */
function isAnchor(entry: SessionEntry): boolean {
  return entry.type === "message" && messageRole(entry) !== "system";
}

/**
 * Sibling information of every user message that has at least one sibling. `entries` may be in any order;
 * `parentOf` defaults to the entry's `parentId` (a tree from `get_tree` passes its own structure).
 */
export function userSiblingIndex(
  entries: Iterable<SessionEntry>,
  parentOf: (entry: SessionEntry) => EntryId | null = (entry) => entry.parentId,
): Map<EntryId, SiblingInfo> {
  const list = [...entries];
  const byId = new Map<EntryId, SessionEntry>();
  for (const entry of list) byId.set(entry.id, entry);

  // Nearest message ancestor of each entry (null: none). Walks are iterative and memoized: sessions can be deep.
  const anchors = new Map<EntryId, EntryId | null>();
  const anchorOf = (start: SessionEntry): EntryId | null => {
    const chain: EntryId[] = [];
    const seen = new Set<EntryId>();
    let found: EntryId | null = null;
    let parentId = parentOf(start);
    while (parentId !== null && parentId !== undefined) {
      const known = anchors.get(parentId);
      if (known !== undefined) {
        found = known;
        break;
      }
      const parent = byId.get(parentId);
      if (!parent || seen.has(parentId)) break;
      if (isAnchor(parent)) {
        found = parent.id;
        break;
      }
      seen.add(parentId);
      // The parent is not an anchor: its own anchor is the one we are looking for.
      chain.push(parentId);
      parentId = parentOf(parent);
    }
    for (const id of chain) anchors.set(id, found);
    return found;
  };

  const groups = new Map<EntryId | null, { entry: SessionEntry; order: number; ts: number }[]>();
  list.forEach((entry, order) => {
    if (!isUserMessage(entry)) return;
    const key = anchorOf(entry);
    const ts = Date.parse(entry.timestamp);
    const members = groups.get(key) ?? [];
    members.push({ entry, order, ts: Number.isFinite(ts) ? ts : 0 });
    groups.set(key, members);
  });

  const out = new Map<EntryId, SiblingInfo>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort((a, b) => a.ts - b.ts || a.order - b.order);
    const group = members.map((m) => m.entry.id);
    for (const [i, id] of group.entries()) out.set(id, { index: i + 1, count: group.length, group });
  }
  return out;
}
