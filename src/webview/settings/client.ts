// State of the settings webview: the host's `SettingsSnapshot` (replaced by `snapshot`, updated by `patch`), the
// selected tab, unsaved edits ("drafts"), operations in flight and inline notices. Requests carry a `reqId` and
// resolve with the reply's data or reject with a `SettingsRequestError`.
//
// Drafts are edits to Pi's files that are not proposals yet (a table cell, an exposure select). "Review diff and
// save" turns them into proposals; the host then shows each diff and asks before writing. Drafts and the tab are
// kept with `setState`, so they survive the panel being hidden or the window reloading.

import type { McpExposure } from "@shared/mcp";
import type { ModelKey } from "@shared/models";
import type { Platform, ThemeKind } from "@shared/protocol/messages";
import {
  applySettingsPatch,
  SETTINGS_SCHEMA,
  type SettingsError,
  type SettingsHostMsg,
  type SettingsIntentName,
  type SettingsIntentRequest,
  type SettingsIntentResponse,
  type SettingsSnapshot,
  type SettingsTab,
} from "@shared/protocol/settings";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { SettingsHost } from "./host";

export const SETTINGS_TABS: readonly SettingsTab[] = ["models", "mcp", "web", "permissions", "advanced"];

/** Unsaved edits of one configured model. Numbers are kept as typed (validated when saved). */
export interface ModelDraft {
  contextWindow?: string;
  maxTokens?: string;
  reasoning?: boolean;
  vision?: boolean;
}

/** Unsaved edits of one MCP server. `null` in `toolExposure` removes the override. */
export interface McpDraft {
  enabled?: boolean;
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure | null>;
}

export interface Drafts {
  models: Record<ModelKey, ModelDraft>;
  /** A different default model chosen with the radio button. */
  defaultModel?: ModelKey;
  /** Keyed by `serverKey(scope, name)`. */
  mcp: Record<string, McpDraft>;
}

export type NoticeTone = "info" | "success" | "warning" | "error";

export interface Notice {
  id: number;
  tone: NoticeTone;
  text: string;
}

export interface SettingsState {
  snapshot: SettingsSnapshot | null;
  status: "connecting" | "live";
  tab: SettingsTab;
  locale: string;
  platform: Platform;
  theme: ThemeKind;
  reducedMotion: boolean;
  drafts: Drafts;
  /** Operations in flight, by key (`models.detect`, `web.test`, `save`, `endpoint:<origin>` …). */
  busy: Record<string, true>;
  notices: Notice[];
}

export type SettingsRequestErrorCode = SettingsError["code"] | "disposed";

export class SettingsRequestError extends Error {
  constructor(
    readonly code: SettingsRequestErrorCode,
    /** Raw detail for logs and a few known values (`no-change`). Not localized. */
    readonly detail: string,
    readonly intent: SettingsIntentName,
  ) {
    super(`${intent}: ${code}${detail ? ` (${detail})` : ""}`);
    this.name = "SettingsRequestError";
  }
}

export function isSettingsRequestError(value: unknown): value is SettingsRequestError {
  return value instanceof SettingsRequestError;
}

/** Intents that wait for the user (consent dialog, browser sign-in) or for slow servers. */
const LONG_INTENTS: Partial<Record<SettingsIntentName, number>> = {
  "proposal.apply": 0,
  "mcp.login": 0,
  "models.deepCheck": 5 * 60_000,
  "mcp.refresh": 5 * 60_000,
  "mcp.proposeImport": 2 * 60_000,
  "web.test": 2 * 60_000,
  "models.detect": 60_000,
};
const DEFAULT_TIMEOUT_MS = 30_000;
const INFO_NOTICE_MS = 6_000;

export interface SettingsClientOptions {
  host: SettingsHost;
  locale?: string;
  platform?: Platform;
  theme?: ThemeKind;
  reducedMotion?: boolean;
  /** Notices that dismiss themselves (off in tests and the gallery). */
  autoDismiss?: boolean;
  /** Prefix of request ids (tests). */
  idPrefix?: string;
}

export interface SettingsActions {
  setTab(tab: SettingsTab): void;
  setModelDraft(key: ModelKey, patch: Partial<ModelDraft>): void;
  clearModelDraft(key: ModelKey): void;
  setDefaultDraft(key: ModelKey | undefined): void;
  setMcpDraft(key: string, patch: McpDraft): void;
  clearMcpDraft(key: string): void;
  clearDrafts(): void;
  notify(tone: NoticeTone, text: string): number;
  dismiss(id: number): void;
  setBusy(key: string, busy: boolean): void;
}

export interface SettingsClient {
  store: StoreApi<SettingsState>;
  actions: SettingsActions;
  request<K extends SettingsIntentName>(name: K, payload: SettingsIntentRequest<K>): Promise<SettingsIntentResponse<K>>;
  /** Resolves true once `predicate` holds for the state (false after `timeoutMs`). */
  waitFor(predicate: (state: SettingsState) => boolean, timeoutMs: number): Promise<boolean>;
  /** Starts listening and posts `ready`. */
  start(): void;
  dispose(): void;
}

export function serverKey(scope: string, name: string): string {
  return `${scope}:${name}`;
}

interface Persisted {
  v: 1;
  tab: SettingsTab;
  drafts: Drafts;
}

function emptyDrafts(): Drafts {
  return { models: {}, mcp: {} };
}

function readPersisted(value: unknown): Partial<Persisted> {
  if (value === null || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1) return {};
  const out: Partial<Persisted> = {};
  if (typeof raw.tab === "string" && (SETTINGS_TABS as readonly string[]).includes(raw.tab)) {
    out.tab = raw.tab as SettingsTab;
  }
  const drafts = raw.drafts as Partial<Drafts> | undefined;
  if (drafts && typeof drafts === "object") {
    out.drafts = {
      models: drafts.models && typeof drafts.models === "object" ? drafts.models : {},
      mcp: drafts.mcp && typeof drafts.mcp === "object" ? drafts.mcp : {},
      ...(typeof drafts.defaultModel === "string" ? { defaultModel: drafts.defaultModel } : {}),
    };
  }
  return out;
}

/** Drops drafts for models and servers that no longer exist. */
function pruneDrafts(drafts: Drafts, snapshot: SettingsSnapshot): Drafts {
  const models = new Set(snapshot.models.configured.map((model) => model.key));
  const servers = new Set(snapshot.mcp.servers.map((server) => serverKey(server.scope, server.name)));
  const keptModels = Object.fromEntries(Object.entries(drafts.models).filter(([key]) => models.has(key)));
  const keptMcp = Object.fromEntries(Object.entries(drafts.mcp).filter(([key]) => servers.has(key)));
  const defaultModel = drafts.defaultModel && models.has(drafts.defaultModel) ? drafts.defaultModel : undefined;
  if (
    Object.keys(keptModels).length === Object.keys(drafts.models).length &&
    Object.keys(keptMcp).length === Object.keys(drafts.mcp).length &&
    defaultModel === drafts.defaultModel
  ) {
    return drafts;
  }
  return { models: keptModels, mcp: keptMcp, ...(defaultModel ? { defaultModel } : {}) };
}

interface Pending {
  name: SettingsIntentName;
  resolve(data: unknown): void;
  reject(error: SettingsRequestError): void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export function createSettingsClient(options: SettingsClientOptions): SettingsClient {
  const { host } = options;
  const persisted = readPersisted(host.getState());
  const store = createStore<SettingsState>(() => ({
    snapshot: null,
    status: "connecting",
    tab: persisted.tab ?? "models",
    locale: options.locale ?? "en",
    platform: options.platform ?? "mac",
    theme: options.theme ?? "dark",
    reducedMotion: options.reducedMotion ?? false,
    drafts: persisted.drafts ?? emptyDrafts(),
    busy: {},
    notices: [],
  }));
  const pending = new Map<string, Pending>();
  const prefix = options.idPrefix ?? Math.random().toString(36).slice(2, 8);
  let counter = 0;
  let noticeCounter = 0;
  let unlisten: (() => void) | undefined;
  let disposed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const persist = () => {
    const { tab, drafts } = store.getState();
    const state: Persisted = { v: 1, tab, drafts };
    try {
      host.setState(state);
    } catch {
      // Not fatal: only convenience state.
    }
  };
  store.subscribe((state, previous) => {
    if (state.tab !== previous.tab || state.drafts !== previous.drafts) persist();
  });

  const postReady = () => host.post({ type: "ready", schema: SETTINGS_SCHEMA });

  const receive = (message: SettingsHostMsg) => {
    switch (message.type) {
      case "snapshot": {
        const snapshot = message.snapshot;
        store.setState((state) => ({ snapshot, status: "live", drafts: pruneDrafts(state.drafts, snapshot) }));
        return;
      }
      case "patch": {
        const current = store.getState().snapshot;
        const next = current ? applySettingsPatch(current, message) : undefined;
        if (!next) {
          // A revision gap (or a patch before the first snapshot): ask for a full snapshot.
          if (current && message.rev <= current.rev) return;
          postReady();
          return;
        }
        store.setState((state) => ({ snapshot: next, drafts: pruneDrafts(state.drafts, next) }));
        return;
      }
      case "reply": {
        const entry = pending.get(message.reqId);
        if (!entry) return;
        pending.delete(message.reqId);
        if (entry.timer) clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.data);
        else entry.reject(new SettingsRequestError(message.error.code, message.error.message ?? "", entry.name));
        return;
      }
      case "reveal":
        actions.setTab(message.tab);
        return;
    }
  };

  const request = <K extends SettingsIntentName>(
    name: K,
    payload: SettingsIntentRequest<K>,
  ): Promise<SettingsIntentResponse<K>> => {
    if (disposed) return Promise.reject(new SettingsRequestError("disposed", "", name));
    const reqId = `${prefix}-${++counter}`;
    const timeoutMs = LONG_INTENTS[name] ?? DEFAULT_TIMEOUT_MS;
    return new Promise<SettingsIntentResponse<K>>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!pending.delete(reqId)) return;
              reject(new SettingsRequestError("timeout", `no reply after ${timeoutMs} ms`, name));
            }, timeoutMs)
          : undefined;
      pending.set(reqId, { name, resolve: (data) => resolve(data as SettingsIntentResponse<K>), reject, timer });
      host.post({ type: "intent", reqId, name, payload } as Extract<
        Parameters<SettingsHost["post"]>[0],
        { type: "intent" }
      >);
    });
  };

  const actions: SettingsActions = {
    setTab(tab) {
      if (store.getState().tab === tab) return;
      store.setState({ tab });
      void request("tab.select", { tab }).catch(() => undefined);
    },
    setModelDraft(key, patch) {
      store.setState((state) => {
        const next: ModelDraft = { ...state.drafts.models[key], ...patch };
        return { drafts: { ...state.drafts, models: { ...state.drafts.models, [key]: next } } };
      });
    },
    clearModelDraft(key) {
      store.setState((state) => {
        if (!(key in state.drafts.models)) return {};
        const { [key]: _removed, ...models } = state.drafts.models;
        return { drafts: { ...state.drafts, models } };
      });
    },
    setDefaultDraft(key) {
      store.setState((state) => {
        const { defaultModel: _old, ...rest } = state.drafts;
        return { drafts: key ? { ...rest, defaultModel: key } : rest };
      });
    },
    setMcpDraft(key, patch) {
      store.setState((state) => {
        const current = state.drafts.mcp[key] ?? {};
        const next: McpDraft = {
          ...current,
          ...patch,
          ...(patch.toolExposure ? { toolExposure: { ...current.toolExposure, ...patch.toolExposure } } : {}),
        };
        return { drafts: { ...state.drafts, mcp: { ...state.drafts.mcp, [key]: next } } };
      });
    },
    clearMcpDraft(key) {
      store.setState((state) => {
        if (!(key in state.drafts.mcp)) return {};
        const { [key]: _removed, ...mcp } = state.drafts.mcp;
        return { drafts: { ...state.drafts, mcp } };
      });
    },
    clearDrafts() {
      store.setState({ drafts: emptyDrafts() });
    },
    notify(tone, text) {
      const id = ++noticeCounter;
      store.setState((state) => ({
        notices: [...state.notices.filter((n) => n.text !== text), { id, tone, text }].slice(-4),
      }));
      if (options.autoDismiss !== false && (tone === "info" || tone === "success")) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          actions.dismiss(id);
        }, INFO_NOTICE_MS);
        timers.add(timer);
      }
      return id;
    },
    dismiss(id) {
      store.setState((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
    },
    setBusy(key, busy) {
      store.setState((state) => {
        if (busy === key in state.busy) return {};
        if (busy) return { busy: { ...state.busy, [key]: true } };
        const { [key]: _removed, ...rest } = state.busy;
        return { busy: rest };
      });
    },
  };

  const waitFor = (predicate: (state: SettingsState) => boolean, timeoutMs: number): Promise<boolean> => {
    if (predicate(store.getState())) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(false);
      }, timeoutMs);
      const unsubscribe = store.subscribe((state) => {
        if (!predicate(state)) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(true);
      });
    });
  };

  return {
    store,
    actions,
    request,
    waitFor,
    start() {
      if (unlisten || disposed) return;
      unlisten = host.listen(receive);
      postReady();
    },
    dispose() {
      disposed = true;
      unlisten?.();
      unlisten = undefined;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const [id, entry] of pending) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new SettingsRequestError("disposed", "", entry.name));
        pending.delete(id);
      }
    },
  };
}
