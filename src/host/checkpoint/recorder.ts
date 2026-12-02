// Records what the agent changes, for rewinds (docs/design/core.md §7.1).
//
//   beforeAllow(gate)   an edit / write is about to be allowed: store the content it will replace as a blob.
//                       The host answers `allow` only after this resolves, so the snapshot always precedes the write.
//   tool_execution_end  hash (and store) what the file holds now, and append the journal record.
//   bash tool, `!cmd`   an `untracked` marker: shell commands can change files we cannot restore. One marker per
//                       user turn is enough, since rewinds start at user messages.
//
// Records are appended in the order the tool calls end. Nothing is written while checkpoints are switched off.

import type { BlobHash, FileChangeRecord, JournalRecord, UntrackedRecord } from "@shared/checkpoint";
import { type GateRequest, HASH_ABSENT } from "@shared/protocol/bridge";
import type { ToolCallId } from "@shared/protocol/common";
import { isKnownEvent, type PiEvent } from "@shared/protocol/pi-rpc";
import type { CheckpointStore, Logger } from "../ports";
import { type FileOps, journalPath, sha256, snapshotFile, snapshotHash } from "./files";

/** Tools whose changes cannot be journaled: an untracked marker is written when one runs. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "pwsh", "shell"]);

export interface RecorderDeps {
  store: CheckpointStore;
  fs: FileOps;
  logger: Logger;
  now(): number;
  /** Pi's id of the session being recorded; undefined before the first hello. */
  sessionId(): string | undefined;
  /** `piAtelier.checkpoints.enabled`. */
  enabled(): boolean;
}

type Pending =
  | { kind: "file"; tool: "edit" | "write"; sessionId: string; path: string; pre: BlobHash | null; ts: number }
  | { kind: "untracked"; tool: string; sessionId: string; cause: UntrackedRecord["cause"]; path?: string; ts: number };

export class CheckpointRecorder {
  private readonly pending = new Map<ToolCallId, Pending>();
  private readonly running = new Map<ToolCallId, string>();
  private lastUserTs = 0;
  private lastMarker: { sessionId: string; ts: number } | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: RecorderDeps) {}

  /** Resolves when every record started so far has been written (tests, rewinds). */
  flushed(): Promise<void> {
    return this.chain;
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain
      .then(task)
      .catch((error: unknown) => this.deps.logger.error("writing a checkpoint failed", error));
  }

  private append(record: Omit<FileChangeRecord, "seq"> | Omit<UntrackedRecord, "seq">): Promise<void> {
    return this.deps.store.append((seq) => [{ ...record, seq } as JournalRecord]).then(() => {});
  }

  /**
   * Called before the host allows a gated call. For `edit` / `write`, saves the content the call will replace.
   * Never throws: a file that cannot be saved is recorded as untracked instead.
   */
  async beforeAllow(gate: Pick<GateRequest, "toolCallId" | "tool" | "input" | "preview">): Promise<void> {
    if (gate.tool !== "edit" && gate.tool !== "write") return;
    if (!this.deps.enabled()) return;
    const sessionId = this.deps.sessionId();
    if (sessionId === undefined) return;
    const ts = this.deps.now();
    try {
      this.pending.set(gate.toolCallId, await this.snapshotBefore(gate, gate.tool, sessionId, ts));
    } catch (error) {
      this.deps.logger.warn(`could not save ${gate.preview?.path ?? gate.tool} before the change`, error);
      const path = gate.preview?.path;
      this.pending.set(gate.toolCallId, {
        kind: "untracked",
        tool: gate.tool,
        sessionId,
        cause: "tool",
        ...(path ? { path: journalPath(path) } : {}),
        ts,
      });
    }
  }

  private async snapshotBefore(
    gate: Pick<GateRequest, "input" | "preview">,
    tool: "edit" | "write",
    sessionId: string,
    ts: number,
  ): Promise<Pending> {
    const preview = gate.preview;
    if (!preview) {
      // No exact preview: Pi could not dry-run, or another extension replaced the tool. The path is not certain.
      return { kind: "untracked", tool, sessionId, cause: "tool", ts };
    }
    const path = journalPath(preview.path);
    if (preview.beforeHash === HASH_ABSENT) return { kind: "file", tool, sessionId, path, pre: null, ts };
    // The preview carries the exact text the call replaces (the disk, or an earlier approved call of the batch).
    if (typeof preview.before === "string" && preview.omitted === undefined) {
      const data = Buffer.from(preview.before, "utf8");
      if (sha256(data) === preview.beforeHash) {
        return { kind: "file", tool, sessionId, path, pre: await this.deps.store.saveBlob(data), ts };
      }
    }
    const snapshot = await snapshotFile(this.deps.fs, preview.path);
    if (snapshot.kind === "content" && snapshot.hash === preview.beforeHash) {
      return { kind: "file", tool, sessionId, path, pre: await this.deps.store.saveBlob(snapshot.data), ts };
    }
    const cause: UntrackedRecord["cause"] =
      snapshot.kind === "tooLarge" || preview.omitted === "tooLarge"
        ? "tooLarge"
        : snapshot.kind === "binary" || preview.omitted === "binary"
          ? "binary"
          : "tool";
    return { kind: "untracked", tool, sessionId, cause, path, ts };
  }

  onEvent(event: PiEvent): void {
    if (!isKnownEvent(event)) return;
    switch (event.type) {
      case "message_start": {
        const message = event.message as { role?: unknown; timestamp?: unknown };
        if (message.role === "user") {
          this.lastUserTs = typeof message.timestamp === "number" ? message.timestamp : this.deps.now();
        }
        return;
      }
      case "tool_execution_start":
        this.running.set(event.toolCallId, event.toolName);
        return;
      case "tool_execution_end": {
        const name = this.running.get(event.toolCallId) ?? event.toolName;
        this.running.delete(event.toolCallId);
        const pending = this.pending.get(event.toolCallId);
        if (pending) {
          this.pending.delete(event.toolCallId);
          this.finish(event.toolCallId, pending);
        } else if (SHELL_TOOLS.has(name)) {
          this.noteShell(name, event.toolCallId);
        }
        return;
      }
      case "agent_settled":
        // Allowed calls that never reported an end (the run was aborted): check what they did.
        for (const [id, pending] of [...this.pending]) {
          this.pending.delete(id);
          this.finish(id, pending);
        }
        this.running.clear();
        return;
      default:
        return;
    }
  }

  /** A shell command ran (the agent's tool, or the user's `!cmd`). */
  noteShell(tool: string, toolCallId?: ToolCallId): void {
    if (!this.deps.enabled()) return;
    const sessionId = this.deps.sessionId();
    if (sessionId === undefined) return;
    const last = this.lastMarker;
    if (last && last.sessionId === sessionId && last.ts >= this.lastUserTs) return;
    const ts = this.deps.now();
    this.lastMarker = { sessionId, ts };
    const id = toolCallId ?? `shell:${ts}`;
    this.enqueue(() => this.append({ kind: "untracked", cause: "shell", tool, sessionId, toolCallId: id, ts }));
  }

  private finish(toolCallId: ToolCallId, pending: Pending): void {
    this.enqueue(async () => {
      if (pending.kind === "untracked") {
        const record: Omit<UntrackedRecord, "seq"> = {
          kind: "untracked",
          cause: pending.cause,
          tool: pending.tool,
          sessionId: pending.sessionId,
          toolCallId,
          ts: pending.ts,
        };
        if (pending.path !== undefined) record.path = pending.path;
        await this.append(record);
        return;
      }
      const snapshot = await snapshotFile(this.deps.fs, pending.path);
      const post = snapshotHash(snapshot);
      if (post === pending.pre) return; // nothing changed (the call failed, or was a no-op)
      if (post === undefined) {
        await this.append({
          kind: "untracked",
          cause: "tool",
          tool: pending.tool,
          sessionId: pending.sessionId,
          toolCallId,
          path: pending.path,
          ts: pending.ts,
        });
        return;
      }
      // Keep the result too: finished edits can then be shown as diffs, and the next change of the file
      // usually starts from it (same blob).
      if (snapshot.kind === "content") await this.deps.store.saveBlob(snapshot.data);
      await this.append({
        kind: pending.tool,
        path: pending.path,
        pre: pending.pre,
        postHash: post,
        sessionId: pending.sessionId,
        toolCallId,
        ts: pending.ts,
      });
    });
  }
}
