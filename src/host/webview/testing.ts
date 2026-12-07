// Test doubles for the webview layer: a fake webview port and a fake ChatSession. Used by *.test.ts only.

import type { PermissionMode } from "@shared/protocol/common";
import type { DeltaBatch } from "@shared/protocol/delta";
import type { Intent, IntentKind } from "@shared/protocol/intents";
import type { HostMsg, UiAction } from "@shared/protocol/messages";
import { type ChatSnapshot, emptySnapshot } from "@shared/protocol/viewmodel";
import type { ChatSession, ChatSessionOptions, IntentResult, Logger, Unsubscribe } from "../ports";
import type { DisposableLike, WebviewPort } from "./link";

class Emitter<T> {
  private readonly listeners = new Set<(value: T) => void>();
  on(listener: (value: T) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  get size(): number {
    return this.listeners.size;
  }
}

export class FakePort implements WebviewPort {
  readonly sent: HostMsg[] = [];
  visible: boolean;
  private readonly messages = new Emitter<unknown>();
  private readonly visibility = new Emitter<boolean>();

  constructor(visible = true) {
    this.visible = visible;
  }

  postMessage(message: HostMsg): Promise<boolean> {
    // Like the real webview: what arrives is a structured clone.
    this.sent.push(structuredClone(message));
    return Promise.resolve(true);
  }
  onDidReceiveMessage(listener: (message: unknown) => void): DisposableLike {
    return { dispose: this.messages.on(listener) };
  }
  onDidChangeVisibility(listener: (visible: boolean) => void): DisposableLike {
    return { dispose: this.visibility.on(listener) };
  }

  /** The webview posts a message. */
  receive(message: unknown): void {
    this.messages.fire(message);
  }
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.visibility.fire(visible);
  }
  types(): string[] {
    return this.sent.map((message) => message.type);
  }
  take(): HostMsg[] {
    return this.sent.splice(0);
  }
  get listenerCount(): number {
    return this.messages.size + this.visibility.size;
  }
}

export class FakeSession implements ChatSession {
  readonly key: string;
  readonly cwd: string;
  readonly incognito: boolean;
  readonly options: ChatSessionOptions;
  title = "New chat";
  mode: PermissionMode = "ask";
  busy = false;
  disposed = false;
  visible: boolean | undefined;
  readonly visibleCalls: boolean[] = [];
  readonly trustChanges: boolean[] = [];
  readonly intents: Intent[] = [];
  current: ChatSnapshot;
  /** Fire `onSnapshotInvalidated` synchronously inside `setVisible(true)`, as a session may do. */
  invalidateOnShow = false;
  handler: (intent: Intent) => Promise<IntentResult> = async () => ({ ok: true, data: null });

  private readonly batches = new Emitter<DeltaBatch>();
  private readonly invalidations = new Emitter<void>();
  private readonly uiActions = new Emitter<UiAction>();
  private readonly titles = new Emitter<string>();

  constructor(options: ChatSessionOptions, key = options.key ?? "chat-1") {
    this.options = options;
    this.key = key;
    this.cwd = options.cwd;
    this.incognito = options.incognito === true;
    this.current = emptySnapshot(key);
  }

  snapshot(): ChatSnapshot {
    return this.current;
  }
  onBatch(listener: (batch: DeltaBatch) => void): Unsubscribe {
    return this.batches.on(listener);
  }
  onSnapshotInvalidated(listener: () => void): Unsubscribe {
    return this.invalidations.on(listener);
  }
  onUiAction(listener: (action: UiAction) => void): Unsubscribe {
    return this.uiActions.on(listener);
  }
  onTitleChanged(listener: (title: string) => void): Unsubscribe {
    return this.titles.on(listener);
  }
  handleIntent<K extends IntentKind>(intent: Extract<Intent, { kind: K }>): Promise<IntentResult<K>> {
    this.intents.push(intent);
    return this.handler(intent) as Promise<IntentResult<K>>;
  }
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.visibleCalls.push(visible);
    if (visible && this.invalidateOnShow) this.invalidations.fire();
  }
  onWorkspaceTrustChanged(trusted: boolean): void {
    this.trustChanges.push(trusted);
  }
  readonly configChanges: string[] = [];
  applyConfigChange(change: "refresh-models" | "reload-session" | "restart-session"): void {
    this.configChanges.push(change);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
  }

  /** Emits a batch and advances the snapshot's seq like a real session. */
  emit(batch: DeltaBatch): void {
    this.current = { ...this.current, seq: batch.to };
    this.batches.fire(batch);
  }
  invalidate(): void {
    this.invalidations.fire();
  }
  action(action: UiAction): void {
    this.uiActions.fire(action);
  }
  rename(title: string): void {
    this.title = title;
    this.titles.fire(title);
  }
  get listenerCount(): number {
    return this.batches.size + this.invalidations.size + this.uiActions.size + this.titles.size;
  }
}

export interface LogLine {
  level: keyof Logger;
  message: string;
}

export function memoryLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const log =
    (level: keyof Logger) =>
    (message: string): void => {
      lines.push({ level, message });
    };
  return { lines, debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}

/** Lets pending promise callbacks run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
