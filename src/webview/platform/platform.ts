// The platform: one object per webview page that owns the host connection, the store and the services around it.
//
//   host messages ──► handleHostMessage ──► store (snapshot mirror, config, theme, status)
//                                       └─► requests / toasts / ui action bus
//   components ──► send(intent) / request(intent) ──► host
//
// Components never touch this object directly except through the hooks in ./react.

import { applyBatch, type DeltaIssue } from "@shared/protocol/delta";
import type { Intent, IntentReply, UiPrefKey } from "@shared/protocol/intents";
import type { Density, HostMsg, InitPayload, UiAction, UiConfig, WebMsg } from "@shared/protocol/messages";
import { type ChatSnapshot, UI_SCHEMA } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { type Announcer, createAnnouncer } from "./announcer";
import { hostToastText, requestErrorText } from "./codes";
import type { HostConnection } from "./host";
import { createLocalActions, type LocalActions } from "./local";
import { createPersister, emptyPersisted, NO_PERSISTER, type PersistedUiState, sanitizePersisted } from "./persist";
import { isRequestError, type RequestOptions, RequestTracker } from "./requests";
import { createResourceCache, type ResourceCache } from "./resources";
import { type ChatStoreApi, createChatStore, type LocalUiState, persistedOf } from "./store";
import { observeTheme } from "./theme";
import { createToastQueue, type ToastAction, type ToastQueue } from "./toasts";
import { createUiActionBus, type UiActionBus } from "./uiActions";

export interface PlatformOptions {
  host: HostConnection;
  init: InitPayload;
  /** Clock for elapsed times. The harness replays fixtures on the fixtures' clock. Defaults to `Date.now`. */
  now?: () => number;
  /** Debounce of `setState` writes. Default 250 ms. */
  persistDelayMs?: number;
  /** Follow the theme classes VS Code sets on <body>. Default true; tests and the gallery turn it off. */
  observeTheme?: boolean;
  /** Document to observe and to flush state on `pagehide`. Defaults to the global document when there is one. */
  doc?: Document | null;
}

export interface PlatformRequestOptions extends RequestOptions {
  /** Show a localized error toast when the request fails. Default true. */
  toast?: boolean;
}

export interface Platform {
  readonly store: ChatStoreApi;
  readonly host: HostConnection;
  readonly local: LocalActions;
  readonly toasts: ToastQueue;
  readonly announcer: Announcer;
  readonly uiActions: UiActionBus;
  readonly resources: ResourceCache;
  /** Fire-and-forget intent. Its effect comes back through the snapshot / delta stream. */
  send(intent: Intent): void;
  /** Intent with a reply. Rejects with `RequestError` (and shows a toast unless `toast: false`). */
  request<I extends Intent>(intent: I, options?: PlatformRequestOptions): Promise<IntentReply<I["kind"]>>;
  /**
   * Changes a UI preference right away and asks the host to save it to VS Code settings (`pref.set`).
   * The host answers with a `config` message once the setting is written.
   */
  setPref<K extends UiPrefKey>(key: K, value: UiConfig[K]): void;
  /** Diagnostics for the extension's output channel. */
  log(level: Extract<WebMsg, { type: "log" }>["level"], message: string): void;
  now(): number;
  /** Starts listening to the host and posts `ready`. Call once, after the first render. Idempotent. */
  start(): void;
  dispose(): void;
}

const DENSITIES: readonly Density[] = ["focus", "standard", "verbose"];

function densityLabel(density: Density): string {
  switch (density) {
    case "focus":
      return l10n.t("Density: focus");
    case "standard":
      return l10n.t("Density: standard");
    case "verbose":
      return l10n.t("Density: verbose");
  }
}

function describeIssues(issues: readonly DeltaIssue[]): string {
  return issues
    .slice(0, 5)
    .map((issue) => `${issue.reason}: ${issue.detail}`)
    .join("; ")
    .slice(0, 2000);
}

export function createPlatform(options: PlatformOptions): Platform {
  const { host, init } = options;
  const now = options.now ?? Date.now;
  const doc = options.doc === undefined ? (typeof document === "undefined" ? null : document) : options.doc;

  // An incognito chat neither reads nor writes VS Code's webview state: its draft, scroll position and session key
  // would be saved with the window's state (core.md §9.6).
  const incognito = init.incognito === true;
  const persisted: PersistedUiState = incognito ? emptyPersisted() : sanitizePersisted(host.getState());
  const store = createChatStore(init, persisted, now());
  const persister = incognito
    ? NO_PERSISTER
    : createPersister(host, () => persistedOf(store.getState()), {
        delayMs: options.persistDelayMs ?? 250,
      });
  const local = createLocalActions(store);
  const toasts = createToastQueue();
  const announcer = createAnnouncer();
  const uiActions = createUiActionBus();
  const tracker = new RequestTracker((message) => host.post(message));

  const post = (message: WebMsg) => host.post(message);
  const log: Platform["log"] = (level, message) => post({ type: "log", level, message });

  const request: Platform["request"] = (intent, requestOptions = {}) => {
    const promise = tracker.request(intent, requestOptions);
    if (requestOptions.toast === false) return promise;
    return promise.catch((error: unknown) => {
      if (isRequestError(error) && error.code !== "disposed") {
        toasts.show({ level: "error", title: requestErrorText(error.code) });
        log("warn", error.message);
      }
      throw error;
    });
  };

  const resources = createResourceCache((intent) => request(intent, { toast: false }));

  const setPref: Platform["setPref"] = (key, value) => {
    store.setState((state) => (state.config[key] === value ? state : { config: { ...state.config, [key]: value } }));
    post({ type: "intent", intent: { kind: "pref.set", key, value } });
  };

  // --- resync -------------------------------------------------------------------------------

  const requestResync = (reason: "gap" | "issue" | "schema", detail: string) => {
    if (store.getState().status === "resyncing") return;
    store.setState({ status: "resyncing" });
    log("warn", `resync (${reason}): ${detail}`);
    post({ type: "resync", reason, detail });
  };

  // --- host messages ------------------------------------------------------------------------

  let schemaReported = false;

  const onSnapshot = (snapshot: ChatSnapshot) => {
    if (snapshot.schema !== UI_SCHEMA) {
      if (!schemaReported) {
        schemaReported = true;
        log("error", `unsupported snapshot schema ${String(snapshot.schema)}; expected ${UI_SCHEMA}`);
        post({ type: "resync", reason: "schema", detail: `webview schema ${UI_SCHEMA}` });
      }
      return;
    }
    const prev = store.getState();
    const sessionChanged = prev.local.sessionKey !== snapshot.sessionKey;
    if (sessionChanged) resources.clear();
    store.setState({
      snapshot,
      status: "live",
      snapshotEpoch: prev.snapshotEpoch + 1,
      local: sessionChanged
        ? {
            ...prev.local,
            sessionKey: snapshot.sessionKey,
            expanded: {},
            scrollAnchor: null,
            dockSelection: null,
          }
        : prev.local,
    });
  };

  const onDeltas = (message: Extract<HostMsg, { type: "deltas" }>) => {
    const state = store.getState();
    // Before the first snapshot, and while waiting for a resync snapshot, batches cannot be applied.
    if (state.status !== "live") return;
    // A batch for another session is a stray from before a rebind; the snapshot that follows replaces everything.
    if (message.sessionKey !== state.snapshot.sessionKey) return;
    const issues: DeltaIssue[] = [];
    const batch = { from: message.from, to: message.to, deltas: message.deltas };
    const result = applyBatch(state.snapshot, batch, (issue) => issues.push(issue));
    if (result.status === "duplicate") return;
    if (result.status === "gap") {
      requestResync("gap", `have seq ${state.snapshot.seq}, got batch ${batch.from}→${batch.to}`);
      return;
    }
    store.setState({ snapshot: result.snapshot });
    if (issues.length > 0) requestResync("issue", describeIssues(issues));
  };

  let undoToastId: number | null = null;
  /** The stash the undo toast offers; the toast goes once that stash is restored or discarded elsewhere. */
  let undoStash: LocalUiState["stashedDraft"] = null;

  const showUndoToast = () => {
    const stash = store.getState().local.stashedDraft;
    if (!stash) return;
    if (undoToastId !== null) toasts.dismiss(undoToastId);
    undoStash = stash;
    // Sticky (it has an action). The composer also offers the kept text until it is restored or discarded.
    undoToastId = toasts.show({
      level: "info",
      title: l10n.t("Your message was replaced. The previous text was kept."),
      action: {
        label: l10n.t("Undo"),
        run: () => {
          local.restoreStashedDraft();
        },
      },
    });
  };

  /** "Show": scrolls to the newest compaction divider, which sits before the first kept message. */
  const showCompaction = (): ToastAction => ({
    label: l10n.t("Show"),
    run: () => {
      const row = store.getState().snapshot.rows.findLast((candidate) => candidate.kind === "compaction");
      if (row) uiActions.emit({ t: "scrollToRow", rowId: row.id });
    },
  });

  const onUiAction = (action: UiAction) => {
    switch (action.t) {
      case "toast": {
        const { toast } = action;
        if (toast.code === "draftReplaced") {
          // `setDraft` already offered undo for the same replacement.
          if (undoToastId !== null && toasts.store.getState().toasts.some((item) => item.id === undoToastId)) break;
          showUndoToast();
          break;
        }
        const text = hostToastText(toast, store.getState().host.locale);
        toasts.show({
          level: toast.level,
          ...text,
          ...(toast.sticky === undefined ? {} : { sticky: toast.sticky }),
          ...(toast.code === "compacted" ? { action: showCompaction() } : {}),
        });
        break;
      }
      case "cycleDensity": {
        const current = store.getState().config.density;
        const next = DENSITIES[(DENSITIES.indexOf(current) + 1) % DENSITIES.length] ?? "standard";
        setPref("density", next);
        announcer.announce(densityLabel(next));
        break;
      }
      case "setDraft":
        if (store.getState().local.draft.text !== action.text) {
          local.replaceDraftWithStash(action.text);
          showUndoToast();
        }
        break;
      case "insertText":
        // Normally the composer inserts at the caret; without a composer mounted, append to the draft.
        if (uiActions.emit(action) === 0) {
          const text = store.getState().local.draft.text;
          local.setDraft(text.length === 0 || /\s$/.test(text) ? text + action.text : `${text} ${action.text}`);
        }
        return;
      default:
        break;
    }
    uiActions.emit(action);
  };

  const handleHostMessage = (message: HostMsg) => {
    switch (message.type) {
      case "snapshot":
        onSnapshot(message.snapshot);
        return;
      case "deltas":
        onDeltas(message);
        return;
      case "reply":
        tracker.settle(message);
        return;
      case "config":
        store.setState((state) => ({
          config: { ...state.config, ...message.config },
          ...(message.theme ? { theme: message.theme } : {}),
        }));
        return;
      case "ui":
        onUiAction(message.action);
        return;
    }
  };

  // --- persistence --------------------------------------------------------------------------

  const unsubscribeStash = store.subscribe((state) => {
    if (undoToastId === null || state.local.stashedDraft === undoStash) return;
    toasts.dismiss(undoToastId);
    undoToastId = null;
    undoStash = null;
  });

  const unsubscribePersist = store.subscribe((state, prev) => {
    const a = state.local;
    const b = prev.local;
    if (a === b) return;
    // The host's tab serializer needs the session key as soon as it is known: write it at once.
    if (a.sessionKey !== b.sessionKey) persister.flush();
    else if (a.draft !== b.draft || a.scrollAnchor !== b.scrollAnchor || a.expanded !== b.expanded)
      persister.schedule();
  });

  // Always write on the way out, so `seq` is current even when nothing else changed.
  const onPageHide = () => persister.flush();
  const onVisibility = () => {
    if (doc?.visibilityState === "hidden") persister.flush();
  };
  doc?.defaultView?.addEventListener("pagehide", onPageHide);
  doc?.addEventListener("visibilitychange", onVisibility);

  // --- theme --------------------------------------------------------------------------------

  const stopTheme =
    options.observeTheme !== false && doc
      ? observeTheme(({ kind, reducedMotion }) => {
          const state = store.getState();
          if ((kind === null || kind === state.theme) && reducedMotion === state.reducedMotion) return;
          store.setState({ ...(kind ? { theme: kind } : {}), reducedMotion });
        }, doc)
      : () => {};

  // --- lifecycle ----------------------------------------------------------------------------

  let unlisten: (() => void) | null = null;

  return {
    store,
    host,
    local,
    toasts,
    announcer,
    uiActions,
    resources,
    send: (intent) => post({ type: "intent", intent }),
    request,
    setPref,
    log,
    now,
    start() {
      if (unlisten) return;
      unlisten = host.listen(handleHostMessage);
      // What this page last showed (restored from setState after a reload), so the host can log / rebind.
      post({
        type: "ready",
        schema: UI_SCHEMA,
        ...(persisted.sessionKey ? { sessionKey: persisted.sessionKey } : {}),
        ...(persisted.sessionKey && persisted.seq !== undefined ? { seq: persisted.seq } : {}),
      });
    },
    dispose() {
      unlisten?.();
      unlisten = null;
      tracker.dispose();
      persister.dispose();
      announcer.dispose();
      stopTheme();
      unsubscribePersist();
      unsubscribeStash();
      doc?.defaultView?.removeEventListener("pagehide", onPageHide);
      doc?.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
