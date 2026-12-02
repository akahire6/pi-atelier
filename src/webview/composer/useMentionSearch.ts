// Debounced `mention.search` (design §9: 80 ms). Stale replies are dropped; the previous results stay visible while
// a new query is in flight so the list does not flicker. Failures are shown inline by the popup (no toast): until
// the host implements the search (Wave 2) it answers "not available", and the typed `@path` simply stays text.

import type { MentionItemVM } from "@shared/protocol/viewmodel";
import { useEffect, useRef, useState } from "react";
import { useRequest } from "../platform";

export const MENTION_DEBOUNCE_MS = 80;
export const MENTION_LIMIT = 30;

export interface MentionResults {
  status: "idle" | "loading" | "ready" | "error";
  items: readonly MentionItemVM[];
  /** The query these items answer. */
  query: string | null;
}

const IDLE: MentionResults = { status: "idle", items: [], query: null };

/** Pass null when no `@` popup is open. */
export function useMentionSearch(query: string | null): MentionResults {
  const request = useRequest();
  const [results, setResults] = useState<MentionResults>(IDLE);
  const generation = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    if (query === null) {
      setResults(IDLE);
      return;
    }
    setResults((prev) => ({ status: "loading", items: prev.items, query: prev.query }));
    const timer = setTimeout(() => {
      request({ kind: "mention.search", query, limit: MENTION_LIMIT }, { toast: false }).then(
        (reply) => {
          if (generation.current === current) setResults({ status: "ready", items: reply.items, query });
        },
        () => {
          if (generation.current === current) setResults({ status: "error", items: [], query });
        },
      );
    }, MENTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, request]);

  return results;
}
