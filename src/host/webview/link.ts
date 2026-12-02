// Connects one webview to one ChatSession. Pure: the webview is reached through `WebviewPort`, so this runs
// under Vitest with a fake.
//
// Protocol (see the header of src/shared/protocol/messages.ts):
//   - `ready` is always answered with a full snapshot; after that, delta batches are forwarded in order.
//   - Nothing is sent while the webview is hidden or not ready. The session is told (`setVisible`) and a
//     fresh snapshot follows when the webview is shown again. Replies and UI actions produced meanwhile are
//     queued and delivered after that snapshot.
//   - `resync` is answered with a snapshot.
//   - Every incoming message is validated with `parseWebMsg`; an invalid one with a usable `reqId` gets an
//     `invalid` reply. Intents with a `reqId` get exactly one reply.

import type { DeltaBatch } from "@shared/protocol/delta";
import type { Intent, UiPrefKey } from "@shared/protocol/intents";
import { REPLY_ERROR_CODES, type ReplyError } from "@shared/protocol/intents";
import {
  type HostMsg,
  parseWebMsg,
  reqIdOf,
  type ThemeKind,
  type UiAction,
  type UiConfig,
} from "@shared/protocol/messages";
import type { ChatSession, IntentResult, Logger, Unsubscribe } from "../ports";
import { diffUiConfig } from "./settingsMap";

export interface DisposableLike {
  dispose(): unknown;
}

/** The parts of a VS Code webview (view or panel) the link needs. */
export interface WebviewPort {
  postMessage(message: HostMsg): PromiseLike<boolean> | boolean | undefined;
  onDidReceiveMessage(listener: (message: unknown) => void): DisposableLike;
  readonly visible: boolean;
  /** Fires when `visible` changes. */
  onDidChangeVisibility(listener: (visible: boolean) => void): DisposableLike;
}

/** The settings and theme the webview renders with. */
export interface UiState {
  config: UiConfig;
  theme: ThemeKind;
}

export interface WebviewLinkOptions {
  port: WebviewPort;
  logger: Logger;
  /** Current settings and theme. */
  readUi(): UiState;
  /** Settings and theme embedded in the HTML that is currently loaded. */
  rendered: UiState;
  /** The webview posted `ready` while no session is bound (a restored tab). `bind` may be called from here. */
  onUnboundReady?(hint: { sessionKey?: string }): void;
  /** Intents the VS Code layer answers itself (for example `pref.set`). Return undefined to pass to the session. */
  localIntent?(intent: Intent): Promise<IntentResult> | undefined;
  /** The bound session's title, on bind and on every change. */
  onTitle?(title: string): void;
  /** Label for log lines. */
  name?: string;
  /** Replies and UI actions kept while the webview cannot receive them. */
  maxQueued?: number;
}

const MAX_LOGGED_REJECTIONS = 20;

/**
 * The `localIntent` of every chat surface: `pref.set` is answered here, by writing the VS Code setting through
 * `setPref`, and never reaches the session (whose handler only reports the mistake). Everything else passes on.
 */
export function prefLocalIntent(
  setPref: (key: UiPrefKey, value: string) => Promise<boolean>,
): (intent: Intent) => Promise<IntentResult> | undefined {
  return (intent) => {
    if (intent.kind !== "pref.set") return undefined;
    return setPref(intent.key, intent.value).then(
      (ok): IntentResult =>
        ok
          ? { ok: true, data: null }
          : { ok: false, error: { code: "invalid", message: `unsupported value for ${intent.key}` } },
      (err: unknown): IntentResult => ({ ok: false, error: { code: "failed", message: errorMessage(err) } }),
    );
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cleanError(error: ReplyError): ReplyError {
  const code = (REPLY_ERROR_CODES as readonly string[]).includes(error?.code) ? error.code : "failed";
  return { code, message: typeof error?.message === "string" ? error.message : String(error?.message) };
}

export class WebviewLink {
  private readonly options: WebviewLinkOptions;
  private readonly portSubs: DisposableLike[];
  private session_: ChatSession | undefined;
  private sessionSubs: Unsubscribe[] = [];
  private webviewReady = false;
  private visible: boolean;
  private needsSnapshot = true;
  private renderedUi: UiState;
  private knownUi: UiState;
  private queue: HostMsg[] = [];
  private disposed = false;
  private rejected = 0;

  constructor(options: WebviewLinkOptions) {
    this.options = options;
    this.visible = options.port.visible;
    this.renderedUi = options.rendered;
    this.knownUi = options.rendered;
    this.portSubs = [
      options.port.onDidReceiveMessage((message) => this.receive(message)),
      options.port.onDidChangeVisibility((visible) => this.changeVisibility(visible)),
    ];
  }

  get session(): ChatSession | undefined {
    return this.session_;
  }

  /** True once the loaded page has posted `ready`. */
  get ready(): boolean {
    return this.webviewReady;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Binds a session (or rebinds to another one; `undefined` detaches). The webview gets a snapshot of the new
   * session as soon as it can receive one. Detaching leaves the old session's visibility alone: whoever binds
   * it next sets it.
   */
  bind(session: ChatSession | undefined): void {
    if (this.disposed || session === this.session_) return;
    for (const off of this.sessionSubs) off();
    this.sessionSubs = [];
    this.session_ = session;
    if (!session) return;
    this.sessionSubs = [
      session.onBatch((batch) => this.forwardBatch(session, batch)),
      session.onSnapshotInvalidated(() => {
        if (this.session_ !== session) return;
        this.needsSnapshot = true;
        this.flushSnapshot();
      }),
      session.onUiAction((action) => {
        if (this.session_ === session) this.ui(action);
      }),
      session.onTitleChanged((title) => {
        if (this.session_ === session) this.options.onTitle?.(title);
      }),
    ];
    this.needsSnapshot = true;
    session.setVisible(this.visible);
    this.flushSnapshot();
    this.options.onTitle?.(session.title);
  }

  /** The HTML was (re)rendered with `ui` embedded; the page reloads and will post `ready` again. */
  rendered(ui: UiState): void {
    this.webviewReady = false;
    this.renderedUi = ui;
    this.knownUi = ui;
    this.needsSnapshot = true;
    this.queue = [];
  }

  /** Settings or theme changed: send the difference now, or when the webview can next receive it. */
  refreshUi(): void {
    if (this.canSend) this.syncUi();
  }

  /** A one-off UI instruction. Queued until the webview is ready and visible. */
  ui(action: UiAction): void {
    this.post({ type: "ui", action });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const session = this.session_;
    for (const off of this.sessionSubs) off();
    this.sessionSubs = [];
    this.session_ = undefined;
    for (const sub of this.portSubs) sub.dispose();
    this.queue = [];
    if (session) {
      try {
        session.setVisible(false);
      } catch (err) {
        this.log("debug", `setVisible(false) failed on dispose: ${errorMessage(err)}`);
      }
    }
  }

  // --- internals -------------------------------------------------------------------------------

  private get canSend(): boolean {
    return this.webviewReady && this.visible && !this.disposed;
  }

  private log(level: keyof Logger, message: string): void {
    this.options.logger[level](this.options.name ? `[${this.options.name}] ${message}` : message);
  }

  private changeVisibility(visible: boolean): void {
    if (this.disposed || visible === this.visible) return;
    this.visible = visible;
    const session = this.session_;
    if (!visible) {
      this.needsSnapshot = true;
      session?.setVisible(false);
      return;
    }
    if (this.webviewReady) this.syncUi();
    this.needsSnapshot = true;
    // May invalidate the snapshot synchronously, which sends it; flushSnapshot below then does nothing.
    session?.setVisible(true);
    this.flushSnapshot();
    this.flushQueue();
  }

  private receive(raw: unknown): void {
    if (this.disposed) return;
    const parsed = parseWebMsg(raw);
    if (!parsed.ok) {
      this.reject(parsed.error, reqIdOf(raw));
      return;
    }
    const message = parsed.value;
    switch (message.type) {
      case "ready":
        this.onReady(message.sessionKey);
        return;
      case "resync":
        this.log("debug", `resync requested (${message.reason}${message.detail ? `: ${message.detail}` : ""})`);
        this.needsSnapshot = true;
        this.flushSnapshot();
        return;
      case "intent":
        void this.onIntent(message.intent, message.reqId);
        return;
      case "log":
        this.log(message.level, `[webview] ${message.message}`);
        return;
    }
  }

  private onReady(sessionKey: string | undefined): void {
    this.webviewReady = true;
    this.knownUi = this.renderedUi;
    if (this.visible) this.syncUi();
    this.needsSnapshot = true;
    if (!this.session_) this.options.onUnboundReady?.(sessionKey === undefined ? {} : { sessionKey });
    this.flushSnapshot();
    this.flushQueue();
  }

  private async onIntent(intent: Intent, reqId: string | undefined): Promise<void> {
    let result: IntentResult;
    try {
      const local = this.options.localIntent?.(intent);
      if (local) result = await local;
      else if (this.session_) result = await this.session_.handleIntent(intent);
      else result = { ok: false, error: { code: "notReady", message: "no chat session is bound to this webview" } };
    } catch (err) {
      result = { ok: false, error: { code: "failed", message: errorMessage(err) } };
    }
    if (!result.ok) this.log("debug", `intent ${intent.kind} failed: ${result.error.code}: ${result.error.message}`);
    if (reqId === undefined) return;
    this.post(
      result.ok
        ? { type: "reply", reqId, ok: true, data: result.data ?? null }
        : { type: "reply", reqId, ok: false, error: cleanError(result.error) },
    );
  }

  private reject(error: string, reqId: string | undefined): void {
    this.rejected++;
    if (this.rejected <= MAX_LOGGED_REJECTIONS) this.log("warn", `rejected a message from the webview: ${error}`);
    else this.log("debug", `rejected a message from the webview: ${error}`);
    if (reqId !== undefined) this.post({ type: "reply", reqId, ok: false, error: { code: "invalid", message: error } });
  }

  private forwardBatch(session: ChatSession, batch: DeltaBatch): void {
    if (session !== this.session_ || !this.canSend || this.needsSnapshot) return;
    this.send({ type: "deltas", sessionKey: session.key, from: batch.from, to: batch.to, deltas: batch.deltas });
  }

  private flushSnapshot(): void {
    const session = this.session_;
    if (!session || !this.needsSnapshot || !this.canSend) return;
    let snapshot: ReturnType<ChatSession["snapshot"]>;
    try {
      snapshot = session.snapshot();
    } catch (err) {
      this.log("error", `could not take a snapshot: ${errorMessage(err)}`);
      return;
    }
    this.needsSnapshot = false;
    this.send({ type: "snapshot", snapshot });
  }

  private syncUi(): void {
    let next: UiState;
    try {
      next = this.options.readUi();
    } catch (err) {
      this.log("warn", `could not read the UI settings: ${errorMessage(err)}`);
      return;
    }
    const patch = diffUiConfig(this.knownUi.config, next.config);
    const themeChanged = next.theme !== this.knownUi.theme;
    this.knownUi = next;
    if (Object.keys(patch).length === 0 && !themeChanged) return;
    this.send({ type: "config", config: patch, ...(themeChanged ? { theme: next.theme } : {}) });
  }

  /** Replies and UI actions: sent now when possible, otherwise queued (oldest dropped beyond the limit). */
  private post(message: HostMsg): void {
    if (this.disposed) return;
    if (this.canSend) {
      this.send(message);
      return;
    }
    this.queue.push(message);
    const max = this.options.maxQueued ?? 200;
    if (this.queue.length > max) {
      const dropped = this.queue.shift();
      this.log("debug", `dropped a queued ${dropped?.type ?? "message"} while the webview could not receive it`);
    }
  }

  private flushQueue(): void {
    if (!this.canSend || this.queue.length === 0) return;
    const pending = this.queue;
    this.queue = [];
    for (const message of pending) this.send(message);
  }

  private send(message: HostMsg): void {
    try {
      const result = this.options.port.postMessage(message);
      if (result && typeof result === "object" && typeof result.then === "function") {
        result.then(
          (delivered) => {
            if (!delivered) this.log("debug", `a ${message.type} message was not delivered`);
          },
          (err: unknown) => this.log("debug", `postMessage failed: ${errorMessage(err)}`),
        );
      }
    } catch (err) {
      this.log("debug", `postMessage failed: ${errorMessage(err)}`);
    }
  }
}
