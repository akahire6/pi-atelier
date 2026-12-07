// The chat store: a zustand vanilla store that mirrors the host's `ChatSnapshot` plus a little webview-local state.
//
// Only the bridge (./platform) writes `snapshot`, `status`, `config` and `theme`. Components read with
// `useChat(selector)` (see ./react) and change local state through `LocalActions` (./local).

import type { InitPayload, ThemeKind, UiConfig } from "@shared/protocol/messages";
import type { ApprovalId, ChatSnapshot } from "@shared/protocol/viewmodel";
import { emptySnapshot } from "@shared/protocol/viewmodel";
import { createStore, type StoreApi } from "zustand/vanilla";
import { type DraftState, EMPTY_DRAFT, type PersistedUiState, type ScrollAnchor } from "./persist";

/**
 * connecting — no snapshot yet (the skeleton is shown)
 * live       — the mirror is in sync with the host
 * resyncing  — a gap or a bad delta was detected; waiting for a fresh snapshot, batches are ignored meanwhile
 */
export type ConnectionStatus = "connecting" | "live" | "resyncing";

/** Facts about where the webview runs. Fixed for the page's lifetime. */
export interface HostInfo {
  view: InitPayload["view"];
  location: InitPayload["location"];
  /** An incognito chat: nothing is written with `setState`, and the chat says it is incognito. */
  incognito: boolean;
  platform: InitPayload["platform"];
  locale: string;
  productName: string;
  extensionVersion: string;
}

export interface LocalUiState {
  /** Session that `expanded` and `scrollAnchor` belong to (persisted). */
  sessionKey: string | null;
  /** Composer text and selection (persisted). */
  draft: DraftState;
  /** Transcript scroll position, or null to follow the bottom (persisted). */
  scrollAnchor: ScrollAnchor | null;
  /** Manual expand / collapse overrides by row id or tool call id (persisted). Use `useExpanded`. */
  expanded: Record<string, boolean>;
  /** Approval selected in the dock. Not persisted. */
  dockSelection: ApprovalId | null;
  /** The draft that a host `setDraft` replaced, kept for "undo". Not persisted. */
  stashedDraft: DraftState | null;
}

export interface ChatState {
  /** The mirrored host snapshot. Replaced by `snapshot` messages, advanced by delta batches. */
  snapshot: ChatSnapshot;
  /** UI settings: from the init payload, patched by `config` messages. */
  config: UiConfig;
  theme: ThemeKind;
  /** `vscode-reduce-motion` on the body, or the OS preference. */
  reducedMotion: boolean;
  status: ConnectionStatus;
  host: HostInfo;
  local: LocalUiState;
  /** Increments on every `snapshot` message. Views that restore scroll position watch it. */
  snapshotEpoch: number;
}

export type ChatStoreApi = StoreApi<ChatState>;

export function initialLocalState(persisted: PersistedUiState): LocalUiState {
  return {
    sessionKey: persisted.sessionKey,
    draft: persisted.draft ?? EMPTY_DRAFT,
    scrollAnchor: persisted.scrollAnchor,
    expanded: persisted.expanded,
    dockSelection: null,
    stashedDraft: null,
  };
}

export function hostInfoOf(init: InitPayload): HostInfo {
  return {
    view: init.view,
    location: init.location,
    incognito: init.incognito === true,
    platform: init.platform,
    locale: init.locale,
    productName: init.productName,
    extensionVersion: init.extensionVersion,
  };
}

/** What is written with `setState` (see `PersistedUiState`: `sessionKey` must stay top-level). */
export function persistedOf(state: Pick<ChatState, "local" | "snapshot" | "status">): PersistedUiState {
  const { local } = state;
  return {
    v: 1,
    sessionKey: local.sessionKey,
    ...(local.sessionKey !== null && state.status !== "connecting" ? { seq: state.snapshot.seq } : {}),
    draft: local.draft,
    scrollAnchor: local.scrollAnchor,
    expanded: local.expanded,
  };
}

export function createChatStore(init: InitPayload, persisted: PersistedUiState, now: number): ChatStoreApi {
  return createStore<ChatState>()(() => ({
    snapshot: emptySnapshot(persisted.sessionKey ?? "", now),
    config: init.config,
    theme: init.theme,
    reducedMotion: false,
    status: "connecting",
    host: hostInfoOf(init),
    local: initialLocalState(persisted),
    snapshotEpoch: 0,
  }));
}
