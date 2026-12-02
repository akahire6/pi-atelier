// React bindings for the platform. Every lane reads state and sends intents through these hooks.
//
//   const phase = useSnapshot((s) => s.run.phase);          // re-renders only when the phase changes
//   const { mode, modes } = useSnapshot(useShallow((s) => ({ mode: s.mode, modes: s.modes })));
//   const send = useSend();  send({ kind: "abort" });
//
// Rules (see src/webview/README.md):
//   - Select the smallest slice you need. A selector that builds a new object or array on every call must be
//     wrapped in `useShallow`, or zustand re-renders forever.
//   - Derive data in the selector or in `useMemo`; never copy store data into component state.

import { findRow } from "@shared/protocol/delta";
import type { Intent } from "@shared/protocol/intents";
import type { UiConfig } from "@shared/protocol/messages";
import type { BodyKey, ChatSnapshot, ImageId, ResultBlock, RowId, RowVM } from "@shared/protocol/viewmodel";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useStore } from "zustand";
import type { Politeness } from "./announcer";
import { type Formatters, formattersFor } from "./format";
import { isComposing } from "./keys";
import type { LocalActions } from "./local";
import type { Platform } from "./platform";
import type { ImageValue, LruResource, ResourceState } from "./resources";
import type { ChatState, HostInfo, LocalUiState } from "./store";
import type { ToastInput } from "./toasts";
import type { UiActionKind, UiActionOf } from "./uiActions";

export { useShallow } from "zustand/react/shallow";

const PlatformContext = createContext<Platform | null>(null);

export function PlatformProvider({ platform, children }: { platform: Platform; children: ReactNode }) {
  return <PlatformContext value={platform}>{children}</PlatformContext>;
}

/** The platform, or null outside a `PlatformProvider` (for primitives that also render in the harness chrome). */
export function useMaybePlatform(): Platform | null {
  return useContext(PlatformContext);
}

/** The platform of the surrounding `PlatformProvider`. Prefer the narrower hooks below. */
export function usePlatform(): Platform {
  const platform = useContext(PlatformContext);
  if (!platform) throw new Error("usePlatform must be used inside <PlatformProvider>");
  return platform;
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

/** Selects from the whole store state (snapshot, config, theme, status, host info, local UI state). */
export function useChat<T>(selector: (state: ChatState) => T): T {
  return useStore(usePlatform().store, selector);
}

/** Selects from the mirrored `ChatSnapshot`. */
export function useSnapshot<T>(selector: (snapshot: ChatSnapshot) => T): T {
  return useStore(usePlatform().store, (state) => selector(state.snapshot));
}

/** The UI settings (`UiConfig`). The object keeps its identity until a setting changes. */
export function useConfig(): UiConfig;
export function useConfig<T>(selector: (config: UiConfig) => T): T;
export function useConfig<T>(selector?: (config: UiConfig) => T): T | UiConfig {
  return useStore(usePlatform().store, (state) => (selector ? selector(state.config) : state.config));
}

/** Selects from the webview-local UI state (draft, scroll anchor, expansion overrides, dock selection). */
export function useLocalUi<T>(selector: (local: LocalUiState) => T): T {
  return useStore(usePlatform().store, (state) => selector(state.local));
}

/** Where the webview runs: `location` (sidebar / editor), `platform` (mac / windows / linux), `locale`. */
export function useHostInfo(): HostInfo {
  return useStore(usePlatform().store, (state) => state.host);
}

/** A transcript row by id, or undefined. Rows keep their identity until a delta touches them. */
export function useRow(rowId: RowId): RowVM | undefined {
  return useStore(usePlatform().store, (state) => findRow(state.snapshot, rowId));
}

// ---------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------

/** Fire-and-forget intents. */
export function useSend(): (intent: Intent) => void {
  return usePlatform().send;
}

/** Intents with a typed reply: `const { models } = await request({ kind: "model.list" })`. */
export function useRequest(): Platform["request"] {
  return usePlatform().request;
}

/** Writers for local UI state (draft, scroll anchor, expansion overrides, dock selection). */
export function useLocalActions(): LocalActions {
  return usePlatform().local;
}

export function useToast(): (toast: ToastInput) => number {
  return usePlatform().toasts.show;
}

/** Screen-reader announcements: `announce(l10n.t("Approval needed"), "assertive")`. */
export function useAnnounce(): (message: string, politeness?: Politeness) => void {
  return usePlatform().announcer.announce;
}

/** Runs `handler` for host UI actions of one kind while the component is mounted. */
export function useUiAction<K extends UiActionKind>(kind: K, handler: (action: UiActionOf<K>) => void): void {
  const bus = usePlatform().uiActions;
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => bus.on(kind, (action) => latest.current(action)), [bus, kind]);
}

/**
 * Expanded state of a collapsible card with the user's manual override applied.
 * `defaultOpen` comes from the density rules; once the user toggles the card, their choice wins and is persisted.
 */
export function useExpanded(key: string, defaultOpen: boolean): [boolean, (open: boolean) => void] {
  const override = useLocalUi((local) => local.expanded[key]);
  const { setExpanded } = useLocalActions();
  const set = useCallback(
    (open: boolean) => setExpanded(key, open === defaultOpen ? null : open),
    [key, defaultOpen, setExpanded],
  );
  return [override ?? defaultOpen, set];
}

// ---------------------------------------------------------------------------------------------
// Time and formatting
// ---------------------------------------------------------------------------------------------

/**
 * The platform clock, re-read every `intervalMs` while `enabled`. Use for elapsed timers
 * (`now - run.since`). The harness runs this clock on the fixtures' timeline.
 */
export function useNow(intervalMs = 1000, enabled = true): number {
  const platform = usePlatform();
  const [now, setNow] = useState(() => platform.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(platform.now());
    const timer = setInterval(() => setNow(platform.now()), intervalMs);
    return () => clearInterval(timer);
  }, [platform, intervalMs, enabled]);
  return enabled ? now : platform.now();
}

/** Formatters bound to the webview's locale: tokens, bytes, durations, times, percentages. */
export function useFormat(): Formatters {
  const locale = useChat((state) => state.host.locale);
  return useMemo(() => formattersFor(locale), [locale]);
}

// ---------------------------------------------------------------------------------------------
// Lazy content
// ---------------------------------------------------------------------------------------------

function useResource<T>(cache: LruResource<T>, key: string | null): ResourceState<T> {
  const subscribe = useCallback(
    (listener: () => void) => (key ? cache.subscribe(key, listener) : () => {}),
    [cache, key],
  );
  const getSnapshot = useCallback(() => (key ? cache.get(key) : IDLE_STATE), [cache, key]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot) as ResourceState<T>;
  useEffect(() => {
    if (key && state.status === "idle") cache.ensure(key);
  }, [cache, key, state.status]);
  return state;
}

const IDLE_STATE: ResourceState<never> = { status: "idle" };

/**
 * Fetches a deferred body with `body.get` and caches it. Pass null until the content is needed (card expanded,
 * row visible). Failures come back as `{ status: "error", code }`; call `retry` to try again.
 */
export function useBody(key: BodyKey | null): ResourceState<ResultBlock[]> & { retry(): void } {
  const cache = usePlatform().resources.bodies;
  const state = useResource(cache, key);
  const retry = useCallback(() => {
    if (key) cache.ensure(key);
  }, [cache, key]);
  return useMemo(() => ({ ...state, retry }), [state, retry]);
}

/** Fetches an image with `image.get` and exposes it as a `blob:` URL. Pass null until it is visible. */
export function useImage(id: ImageId | null): ResourceState<ImageValue> {
  return useResource(usePlatform().resources.images, id);
}

// ---------------------------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------------------------

/**
 * Listens to keydown on the window while mounted and `enabled`. Events that are part of an IME composition are
 * never passed on, so global shortcuts are IME-safe by default.
 */
export function useGlobalKeydown(handler: (event: KeyboardEvent) => void, enabled = true): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposing(event)) return;
      latest.current(event);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
