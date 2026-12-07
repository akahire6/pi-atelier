// Test harness: a ChatSessionImpl wired to the fakes, plus a "webview" mirror that applies every emitted
// batch with the shared `applyBatch`. `expectMirrored()` asserts the core invariant: the host's snapshot
// equals what the mirror got from the batches.

import { applyBatch, type DeltaIssue } from "@shared/protocol/delta";
import type { Intent, IntentKind } from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import type { AgentMessage, AssistantContent, AssistantMessage, PiEvent, SessionEntry } from "@shared/protocol/pi-rpc";
import type { ChatSnapshot, RowVM } from "@shared/protocol/viewmodel";
import { expect, vi } from "vitest";
import type { IdeContext } from "../../ide/types";
import type { IntentResult, SessionDeps } from "../../ports";
import { ChatSessionImpl } from "../chatSession";
import {
  assistantMessage,
  blockEnds,
  messageEnd,
  messageEntry,
  messageStart,
  streamText,
  streamThinking,
  streamToolCall,
} from "./events";
import { type DepsOptions, type FakeConnection, fakeDeps } from "./fakes";

export const NOW = Date.UTC(2026, 11, 2, 5, 0, 0);

export class Mirror {
  snapshot: ChatSnapshot;
  readonly issues: DeltaIssue[] = [];
  gaps = 0;
  batches = 0;
  resyncs = 0;

  constructor(session: ChatSessionImpl) {
    this.snapshot = session.snapshot();
    session.onBatch((batch) => {
      this.batches += 1;
      const result = applyBatch(this.snapshot, batch, (issue) => this.issues.push(issue));
      if (result.status === "gap") {
        this.gaps += 1;
        this.snapshot = session.snapshot();
        return;
      }
      this.snapshot = result.snapshot;
    });
    session.onSnapshotInvalidated(() => {
      this.resyncs += 1;
      this.snapshot = session.snapshot();
    });
  }
}

export interface HarnessOptions extends DepsOptions {
  sessionFile?: string;
  /** An incognito chat (core.md §9.6). */
  incognito?: boolean;
  /** Extra dependencies (for example `incognitoFolders` or `checkpoints`). */
  deps?: Partial<SessionDeps>;
  /** Do not make the chat visible (and so do not start Pi) yet. */
  noStart?: boolean;
  /** File contents for provisional previews, by absolute path (missing → new file). */
  files?: Record<string, string>;
  setup?: (connection: FakeConnection, index: number) => void;
  /** The editor context behind the tray (a `FakeIde` from src/host/ide/testing). */
  ide?: IdeContext;
}

export async function createHarness(options: HarnessOptions = {}) {
  const env = fakeDeps(options);
  if (options.setup) env.launcher.options.setup = options.setup;
  const files = options.files ?? {};
  const session = new ChatSessionImpl(
    {
      cwd: "/work/app",
      key: "k1",
      ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
      ...(options.incognito ? { incognito: true } : {}),
    },
    // The same object as `h.deps`: tests change dependencies after the session exists.
    Object.assign(env.deps, options.ide ? { ide: options.ide } : {}, options.deps),
    { readFile: async (abs) => (abs in files ? (files[abs] ?? null) : null) },
  );
  const mirror = new Mirror(session);
  const actions: UiAction[] = [];
  const titles: string[] = [];
  session.onUiAction((action) => actions.push(action));
  session.onTitleChanged((title) => titles.push(title));
  const h = {
    ...env,
    session,
    mirror,
    uiActions: actions,
    titles,
    get conn(): FakeConnection {
      return env.launcher.connection;
    },
    get bridge() {
      return env.launcher.bridge;
    },
    get snap(): ChatSnapshot {
      return session.current();
    },
    rows(): RowVM[] {
      return session.current().rows;
    },
    row(id: string): RowVM | undefined {
      return session.current().rows.find((r) => r.id === id);
    },
    lastRow(kind?: RowVM["kind"]): RowVM | undefined {
      const rows = session.current().rows.filter((r) => kind === undefined || r.kind === kind);
      return rows[rows.length - 1];
    },
    /** Lets timers (batching, hello) and queued work (reconciliation) run. */
    async settle(ms = 50): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
      await session.settled();
      await vi.advanceTimersByTimeAsync(ms);
      await session.settled();
    },
    /** Parameters of every `prompt` command sent to the current process. */
    prompts(): Record<string, unknown>[] {
      return env.launcher.connection.requests.filter((r) => r.type === "prompt").map((r) => r.params);
    },
    /** Runs an intent, advancing fake time while it waits (starting Pi waits for the hello timer). */
    async intent<K extends IntentKind>(intent: Extract<Intent, { kind: K }>): Promise<IntentResult<K>> {
      let finished = false;
      const promise = session.handleIntent(intent).finally(() => {
        finished = true;
      });
      for (let i = 0; i < 50 && !finished; i++) await vi.advanceTimersByTimeAsync(10);
      return promise;
    },
    emit(...events: PiEvent[]): void {
      env.launcher.connection.emit(...events);
    },
    /** Appends a message as Pi persists it, as the child of the current leaf. */
    persist(id: string, message: AgentMessage): SessionEntry {
      const conn = env.launcher.connection;
      const e = messageEntry(id, conn.leafId, message);
      conn.entries.push(e);
      conn.leafId = id;
      return e;
    },
    persistEntry(e: SessionEntry): void {
      const conn = env.launcher.connection;
      conn.entries.push({ ...e, parentId: conn.leafId } as SessionEntry);
      conn.leafId = e.id;
    },
    /** Streams one assistant message the way Pi 1.0.2 does: start, deltas, deferred `*_end`s, end. */
    assistant(
      content: AssistantContent[],
      opts: Partial<Omit<AssistantMessage, "role" | "content">> = {},
    ): AssistantMessage {
      const final = assistantMessage(content, { timestamp: Date.now(), ...opts });
      const conn = env.launcher.connection;
      conn.emit(messageStart(final));
      content.forEach((block, i) => {
        const b = block as {
          type: string;
          text?: string;
          thinking?: string;
          id?: string;
          name?: string;
          arguments?: unknown;
        };
        if (b.type === "text") conn.emit(...streamText(i, b.text ?? ""));
        else if (b.type === "thinking") conn.emit(...streamThinking(i, b.thinking ?? ""));
        else conn.emit(...streamToolCall(i, b.id ?? "", b.name ?? "", JSON.stringify(b.arguments ?? {})));
      });
      conn.emit(...blockEnds(content), messageEnd(final));
      return final;
    },
    /** The invariant: what the webview built from batches equals the host's snapshot. */
    expectMirrored(): void {
      const snap = session.snapshot();
      expect(mirror.issues).toEqual([]);
      expect(mirror.gaps).toBe(0);
      expect(mirror.snapshot).toEqual(snap);
      expect(JSON.stringify(snap)).not.toMatch(/"data":"[A-Za-z0-9+/=]{16,}"/);
    },
  };
  if (!options.noStart) {
    session.setVisible(true);
    await h.settle();
  }
  return h;
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
