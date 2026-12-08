// The transcript region (README §9, design §7, §12, §14): owns its scroll container.
//
//   - Turns render as `.pia-turn` blocks with `content-visibility: auto` (all but the newest) and the user row of
//     each turn sticky at the top (`config.pinPrompt`). No virtualization (design §2 row 3, spike (a)).
//   - Follow the bottom while the user is there; any upward scroll by the user releases it and shows "Jump to latest";
//     a new user row (sending) or `scrollToBottom` re-engages it.
//   - Paging: a sentinel above the first row asks for `rows.loadBefore` while it is still 1500 px above the viewport,
//     so loading starts before the user reaches the top. Native scroll anchoring keeps the position on `rows.prepend`,
//     except at `scrollTop === 0`, where Chromium does not anchor: then the first visible row's offset, measured
//     before the commit, is restored in a layout effect (README §10 (a)).
//   - The first visible row and its offset are saved as the persisted scroll anchor and restored on every snapshot
//     (`snapshotEpoch`); null means "following the bottom".
//   - `role="feed"` of `article`s with a roving tabindex; ↑/↓ move between messages.

import type { RowVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import {
  type FocusEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useAnnounce,
  useChat,
  useConfig,
  useFormat,
  useLocalActions,
  usePlatform,
  useRequest,
  useSnapshot,
  useUiAction,
} from "../platform";
import { Button, EmptyState } from "../ui";
import { TranscriptContext, type TranscriptView } from "./context";
import {
  applyAnchor,
  BOTTOM_SLACK,
  distanceFromBottom,
  findRowElement,
  type MeasuredAnchor,
  measureAnchor,
} from "./scroll";
import { TurnView } from "./Turn";
import { groupTurns, rowsPrepended, userRowAppended } from "./turns";
import "./transcript.css";

/** Start loading older rows while the sentinel is this far above the viewport. */
const PAGING_MARGIN = "1500px 0px 0px 0px";
/** Space between a pinned prompt and the row `scrollToRow` brings up below it. */
const PINNED_GAP_PX = 8;
/** A scroll counts as the user's own when it follows one of their inputs within this time. */
const USER_INPUT_MS = 1000;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export function MessageList() {
  const platform = usePlatform();
  const rows = useSnapshot((s) => s.rows);
  const page = useSnapshot((s) => s.page);
  const epoch = useChat((s) => s.snapshotEpoch);
  const incognito = useChat((s) => s.host.incognito);
  const config = useConfig();
  const format = useFormat();
  const request = useRequest();
  const announce = useAnnounce();
  const { setScrollAnchor } = useLocalActions();

  const view = useMemo<TranscriptView>(
    () => ({
      density: config.density,
      thinking: config.thinking,
      showPerf: config.showPerf,
      showTimestamps: config.showTimestamps,
      format,
    }),
    [config.density, config.thinking, config.showPerf, config.showTimestamps, format],
  );
  const turns = useMemo(() => groupTurns(rows, config.density), [rows, config.density]);

  const scroller = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  // The row that takes Tab focus in the feed (roving tabindex); null means the newest row.
  const [activeId, setActiveId] = useState<string | null>(null);

  // --- follow the bottom ---------------------------------------------------------------------

  const following = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const lastTop = useRef(0);
  const userInputAt = useRef(Number.NEGATIVE_INFINITY);
  const measured = useRef<MeasuredAnchor | null>(null);
  const saveFrame = useRef(0);

  const setFollowing = useCallback((value: boolean) => {
    following.current = value;
    setAtBottom(value);
  }, []);

  const stick = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, []);

  /** Saves the anchor (or null while following) on the next frame; at most once per frame. */
  const scheduleSave = useCallback(() => {
    if (saveFrame.current) return;
    saveFrame.current = requestAnimationFrame(() => {
      saveFrame.current = 0;
      const el = scroller.current;
      if (!el) return;
      if (following.current) {
        measured.current = null;
        setScrollAnchor(null);
        return;
      }
      const anchor = measureAnchor(el);
      measured.current = anchor;
      if (anchor) setScrollAnchor({ rowId: anchor.rowId, offset: anchor.offset });
    });
  }, [setScrollAnchor]);

  useEffect(() => () => cancelAnimationFrame(saveFrame.current), []);

  const markInput = useCallback(() => {
    userInputAt.current = performance.now();
  }, []);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const top = el.scrollTop;
    if (distanceFromBottom(el) <= BOTTOM_SLACK) {
      if (!following.current) setFollowing(true);
    } else if (following.current) {
      const byUser = performance.now() - userInputAt.current < USER_INPUT_MS;
      const bigJump = top < lastTop.current - el.clientHeight;
      // An upward scroll by the user (or a jump such as find-in-page) releases; anything else (content that
      // changed size above) keeps following.
      if ((byUser && top < lastTop.current - 1) || bigJump) setFollowing(false);
      else stick();
    }
    lastTop.current = el.scrollTop;
    scheduleSave();
  }, [setFollowing, stick, scheduleSave]);

  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    stick();
    scheduleSave();
  }, [setFollowing, stick, scheduleSave]);

  // --- restore on every snapshot (mount, reload, resync, session switch) ---------------------

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per snapshot (epoch); rows are read from the DOM
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const anchor = platform.store.getState().local.scrollAnchor;
    const restoredAt = performance.now();
    // Stop following before moving, so the scroll this causes is not taken for content growth.
    if (anchor && findRowElement(el, anchor.rowId)) following.current = false;
    if (anchor && applyAnchor(el, anchor) && distanceFromBottom(el) > BOTTOM_SLACK) {
      setFollowing(false);
      measured.current = measureAnchor(el);
    } else {
      setFollowing(true);
      stick();
    }
    lastTop.current = el.scrollTop;
    // Turns below the fold settle from their estimated size on the next frame: apply once more unless the user moved.
    const frame = requestAnimationFrame(() => {
      if (!scroller.current || userInputAt.current > restoredAt) return;
      if (following.current) stick();
      else if (anchor) applyAnchor(el, anchor);
      lastTop.current = el.scrollTop;
    });
    return () => cancelAnimationFrame(frame);
  }, [epoch]);

  // --- after every commit: follow, re-engage on send, correct a prepend at the very top -------

  // After a corrected prepend, the turns just above the viewport render for real on the next frames and change from
  // their estimated size, which Chromium does not compensate here (measured in the transcript benchmark: +17 px one
  // frame later). Keep the anchor in place for a few frames unless the user scrolls.
  const holdFrame = useRef(0);
  const holdAnchor = useCallback((anchor: MeasuredAnchor) => {
    cancelAnimationFrame(holdFrame.current);
    const since = performance.now();
    let frames = 4;
    const step = () => {
      const el = scroller.current;
      if (!el || following.current || userInputAt.current > since || frames-- <= 0) return;
      applyAnchor(el, anchor);
      lastTop.current = el.scrollTop;
      holdFrame.current = requestAnimationFrame(step);
    };
    holdFrame.current = requestAnimationFrame(step);
  }, []);
  useEffect(() => () => cancelAnimationFrame(holdFrame.current), []);

  const previousRows = useRef<readonly RowVM[]>(rows);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const before = previousRows.current;
    previousRows.current = rows;
    if (before !== rows) {
      if (userRowAppended(before, rows)) {
        setFollowing(true);
      } else if (!following.current && rowsPrepended(before, rows)) {
        const anchor = measured.current;
        if (anchor && anchor.scrollTop < 1) {
          applyAnchor(el, anchor);
          holdAnchor(anchor);
        }
      }
    }
    if (following.current) {
      if (distanceFromBottom(el) > 0.5) stick();
    } else if (before !== rows) {
      measured.current = measureAnchor(el);
    }
    lastTop.current = el.scrollTop;
  });

  // While following, stay at the bottom when the content grows without a commit (highlighting, math, images, a card
  // opening) and when the transcript itself gets shorter (the composer, the queue, the tray or the dock grows below
  // it): a shrinking viewport keeps its scrollTop and would hide the end of the last answer.
  useEffect(() => {
    const content = feed.current;
    const viewport = scroller.current;
    if (!content || !viewport || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (following.current) stick();
    });
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [stick]);

  useUiAction("scrollToBottom", jumpToLatest);
  useUiAction("scrollToRow", ({ rowId }) => {
    const el = scroller.current;
    const row = el ? findRowElement(el, rowId) : null;
    if (!el || !row) return;
    setFollowing(false);
    row.scrollIntoView({ block: "start" });
    // The turn's pinned prompt (sticky at the top) would cover the row: bring the row out from under it. A
    // compaction divider, for example, sits inside a turn, right after its prompt (live test, 2026-12-03).
    const pinned = row.closest("[data-pin-prompt]")
      ? row.closest(".pia-turn")?.querySelector<HTMLElement>(".pia-row--user")
      : null;
    if (pinned && pinned !== row) el.scrollTop -= pinned.offsetHeight + PINNED_GAP_PX;
    lastTop.current = el.scrollTop;
    setActiveId(rowId);
    row.focus({ preventScroll: true });
    scheduleSave();
  });

  // --- paging -----------------------------------------------------------------------------------

  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const loadOlder = useCallback(() => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    request({ kind: "rows.loadBefore" })
      .then(({ loaded }) => {
        if (loaded > 0) {
          announce(
            loaded === 1
              ? l10n.t("Loaded 1 earlier message")
              : l10n.t("Loaded {0} earlier messages", format.integer(loaded)),
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        loadingRef.current = false;
        setLoading(false);
      });
  }, [request, announce, format]);

  useEffect(() => {
    const target = sentinel.current;
    const root = scroller.current;
    if (!target || !root || !page.hasMoreBefore || loading || typeof IntersectionObserver === "undefined") return;
    // A fresh observer reports the current state at once, so a sentinel that is still near after a page loaded
    // asks for the next one.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadOlder();
      },
      { root, rootMargin: PAGING_MARGIN },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [page.hasMoreBefore, loading, loadOlder]);

  // --- roving tabindex --------------------------------------------------------------------------

  const lastRowId = turns.at(-1)?.rows.at(-1)?.id ?? null;
  const active =
    activeId !== null && turns.some((turn) => turn.rows.some((row) => row.id === activeId)) ? activeId : lastRowId;

  const onFeedFocus = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const article = (event.target as HTMLElement).closest<HTMLElement>("article[data-row-id]");
    const id = article?.dataset.rowId;
    if (id) setActiveId(id);
  }, []);

  const onFeedKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      if (!target.matches("article[data-row-id]") || event.altKey || event.ctrlKey || event.metaKey) return;
      // PageUp / PageDown / Space keep scrolling natively, so a long answer can still be read by keyboard.
      const forward = event.key === "ArrowDown";
      const backward = event.key === "ArrowUp";
      if (!forward && !backward) return;
      const articles = [...(feed.current?.querySelectorAll<HTMLElement>("article[data-row-id]") ?? [])];
      const index = articles.indexOf(target);
      const next = articles[index + (forward ? 1 : -1)];
      event.preventDefault();
      if (!next) return;
      markInput();
      if (backward && following.current) setFollowing(false);
      next.focus();
    },
    [markInput, setFollowing],
  );

  const onScrollerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (SCROLL_KEYS.has(event.key)) markInput();
    },
    [markInput],
  );

  // --- render -----------------------------------------------------------------------------------

  const empty = rows.length === 0 && !page.hasMoreBefore;
  let offset = 0;

  return (
    <div
      className="pia-transcript"
      data-region="transcript"
      // Kept for chat/App.test.tsx, which finds the transcript region by this attribute (lane 4's placeholder name).
      data-placeholder="transcript"
      {...(config.pinPrompt ? { "data-pin-prompt": "" } : {})}
    >
      {/* The handlers only note that the user is scrolling (wheel, drag, keys) to tell their scrolls from layout
          changes; the element itself is not a control. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: passive input tracking on the scroll container */}
      <div
        ref={scroller}
        className="pia-transcript__scroller"
        onScroll={onScroll}
        onWheel={(event) => {
          markInput();
          if (event.deltaY < 0 && following.current) setFollowing(false);
        }}
        onPointerDown={markInput}
        onTouchStart={markInput}
        onKeyDown={onScrollerKeyDown}
      >
        <div className="pia-column pia-transcript__column">
          {page.hasMoreBefore && (
            <div ref={sentinel} className="pia-transcript__more">
              <Button size="sm" variant="ghost" icon="fold-up" busy={loading} onClick={loadOlder}>
                {page.hiddenBefore === 1
                  ? l10n.t("Load 1 earlier message")
                  : l10n.t("Load {0} earlier messages", format.integer(page.hiddenBefore))}
              </Button>
            </div>
          )}
          {empty && !incognito && (
            <EmptyState icon="comment-discussion" title={l10n.t("Start a conversation")}>
              {l10n.t("Ask Pi to explain, change or review code. Type @ to attach files and / for commands.")}
            </EmptyState>
          )}
          {empty && incognito && (
            <EmptyState icon="eye-closed" title={l10n.t("Incognito chat")} className="pia-empty--incognito">
              <p>
                {l10n.t(
                  "Nothing from this chat is saved on this device: no session file, no checkpoints on disk, no log lines, and Pi's temporary files are deleted when the chat closes.",
                )}
              </p>
              <p>
                {l10n.t(
                  "Closing this tab or reloading the window ends the conversation for good, and so does restarting Pi. Rewinding works while the tab is open.",
                )}
              </p>
              <p>
                {l10n.t(
                  "Your model server still receives the conversation, as in any chat, and Pi still remembers the model you pick as its default.",
                )}
              </p>
            </EmptyState>
          )}
          {turns.length > 0 ? (
            <div
              ref={feed}
              className="pia-transcript__feed"
              role="feed"
              aria-label={l10n.t("Messages")}
              // Only while older messages are being added (the feed pattern); a run streams into one article.
              aria-busy={loading}
              onFocus={onFeedFocus}
              onKeyDown={onFeedKeyDown}
            >
              <TranscriptContext value={view}>
                {turns.map((turn, i) => {
                  const base = page.hiddenBefore + offset + 1;
                  offset += turn.rows.length;
                  return (
                    <TurnView
                      key={turn.key}
                      turn={turn}
                      base={base}
                      activeId={active !== null && turn.rows.some((row) => row.id === active) ? active : null}
                      density={config.density}
                      last={i === turns.length - 1}
                    />
                  );
                })}
              </TranscriptContext>
            </div>
          ) : (
            // A feed must contain articles (axe aria-required-children): an empty transcript keeps only the container.
            <div ref={feed} className="pia-transcript__feed" />
          )}
        </div>
      </div>
      {!atBottom && (
        <div className="pia-transcript__jump">
          <Button size="sm" icon="arrow-down" onClick={jumpToLatest}>
            {l10n.t("Jump to latest")}
          </Button>
        </div>
      )}
    </div>
  );
}
