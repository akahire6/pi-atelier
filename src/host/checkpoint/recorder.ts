// Records what the agent changes, for rewinds (docs/design/core.md §7.1).
//
//   beforeAllow(gate)   an edit / write is about to be allowed: store the content it will replace as a blob.
//                       The host answers `allow` only after this resolves, so the snapshot always precedes the write.
//   tool_execution_end  the call really ran: hash (and store) what the file holds now, and append the journal record.
//                       When the file does not hold what the approved call writes, someone else changed it between
//                       the approval and the execution (the user, or an earlier call of the batch that failed): the
//                       saved content is then not what the call replaced, and the change is recorded as untracked.
//   bash tool, `!cmd`   an `untracked` marker: shell commands can change files we cannot restore. One marker per
//                       user turn is enough, since rewinds start at user messages.
//
// A prepared entry is only a candidate. It is dropped when the call does not run: its gate is re-issued (the file
// changed, so the snapshot is stale), denied, cancelled or gone, the run settles, or the process exits. A record
// for a call that did not run would claim the user's own change as the agent's, and a rewind would then
// overwrite it without asking.
//
// Records are appended in the order the tool calls end. Nothing is written while checkpoints are switched off.

import type { BlobHash, FileChangeRecord, JournalRecord, UntrackedRecord } from "@shared/checkpoint";
import { type GateRequest, HASH_ABSENT } from "@shared/protocol/bridge";
import type { ToolCallId } from "@shared/protocol/common";
import { isKnownEvent, type PiEvent } from "@shared/protocol/pi-rpc";
import type { CheckpointStore, Logger } from "../ports";
import {
  type CreatedDirsField,
  type FileOps,
  journalPath,
  missingParents,
  sha256,
  snapshotFile,
  snapshotHash,
} from "./files";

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
  | {
      kind: "file";
      tool: "edit" | "write";
      sessionId: string;
      path: string;
      pre: BlobHash | null;
      ts: number;
      /**
       * Hash of what the call writes, when the preview had it (or the user's version, when the user changed the
       * proposal). A finished call whose file holds anything else is not recorded as a change.
       */
      afterHash?: BlobHash;
      /** Folders the write creates for a new file (journal paths). */
      createdDirs?: string[];
    }
  | { kind: "untracked"; tool: string; sessionId: string; cause: UntrackedRecord["cause"]; path?: string; ts: number };

/** How a call ended, from its `tool_execution_end`. */
type Outcome = "succeeded" | "failedAfterRunning";

/** Text with a byte order mark at its start (built from its code: no invisible character in the source). */
const BOM = String.fromCharCode(0xfeff);

/**
 * What the approved call writes: the proposal, or the user's own version of it. The bridge sends the user's version
 * as `content` for a write, and as one replacement of the whole text for an edit, which Pi's edit tool applies the
 * way it applies every edit: line endings as the file has them, its byte order mark kept.
 */
function writtenText(
  tool: "edit" | "write",
  preview: { before?: string | null; after?: string },
  content: string | undefined,
): string | undefined {
  if (content === undefined) return typeof preview.after === "string" ? preview.after : undefined;
  if (tool === "write") return content;
  if (typeof preview.before !== "string") return undefined;
  const bom = preview.before.startsWith(BOM) ? BOM : "";
  const text = bom === "" ? preview.before : preview.before.slice(1);
  const lf = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return bom + (lineEnding(text) === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf);
}

/** The line ending Pi's edit tool keeps for a file: the one its first line break uses. */
function lineEnding(text: string): "\n" | "\r\n" {
  const lf = text.indexOf("\n");
  const crlf = text.indexOf("\r\n");
  return lf !== -1 && crlf !== -1 && crlf < lf ? "\r\n" : "\n";
}

export class CheckpointRecorder {
  private readonly pending = new Map<ToolCallId, Pending>();
  private readonly running = new Map<ToolCallId, string>();
  /** Shell calls the policy allowed as read-only (`noteReadOnlyShell`), until they end. */
  private readonly readOnlyShells = new Set<ToolCallId>();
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
   * Never throws: a file that cannot be saved is recorded as untracked instead. Whatever an earlier revision of the
   * gate prepared is dropped first. `live` tells whether the gate can still be allowed once the save is done: when
   * it cannot (Stop, abort, process exit meanwhile), nothing is kept.
   */
  async beforeAllow(
    gate: Pick<GateRequest, "toolCallId" | "tool" | "input" | "preview">,
    live?: () => boolean,
    /** `content`: the user's own version of the proposal, which the allow carries (core.md §6.4). */
    options: { content?: string } = {},
  ): Promise<void> {
    this.pending.delete(gate.toolCallId);
    if (gate.tool !== "edit" && gate.tool !== "write") return;
    if (!this.deps.enabled()) return;
    const sessionId = this.deps.sessionId();
    if (sessionId === undefined) return;
    const ts = this.deps.now();
    let entry: Pending;
    try {
      entry = await this.snapshotBefore(gate, gate.tool, sessionId, ts, options.content);
    } catch (error) {
      this.deps.logger.warn(`could not save ${gate.preview?.path ?? gate.tool} before the change`, error);
      const path = gate.preview?.path;
      entry = {
        kind: "untracked",
        tool: gate.tool,
        sessionId,
        cause: "tool",
        ...(path ? { path: journalPath(path) } : {}),
        ts,
      };
    }
    if (live && !live()) return;
    this.pending.set(gate.toolCallId, entry);
  }

  /** The call's gate was issued again, denied or went away: what was prepared for it is void. */
  discard(toolCallId: ToolCallId): void {
    this.pending.delete(toolCallId);
  }

  /**
   * The policy allowed this shell call because it only reads (`ls`, `cat`, `git status`…): it changes no file, so
   * it does not make the checkpoint incomplete.
   */
  noteReadOnlyShell(toolCallId: ToolCallId): void {
    this.readOnlyShells.add(toolCallId);
  }

  /** The process is gone: no prepared call can run any more. */
  reset(): void {
    this.pending.clear();
    this.running.clear();
    this.readOnlyShells.clear();
  }

  private async snapshotBefore(
    gate: Pick<GateRequest, "input" | "preview">,
    tool: "edit" | "write",
    sessionId: string,
    ts: number,
    content: string | undefined,
  ): Promise<Pending> {
    const preview = gate.preview;
    if (!preview) {
      // No exact preview: Pi could not dry-run, or another extension replaced the tool. The path is not certain.
      return { kind: "untracked", tool, sessionId, cause: "tool", ts };
    }
    const path = journalPath(preview.path);
    const written = preview.omitted === undefined ? writtenText(tool, preview, content) : undefined;
    const after = written === undefined ? {} : { afterHash: sha256(Buffer.from(written, "utf8")) };
    if (preview.beforeHash === HASH_ABSENT) {
      const created = (await missingParents(this.deps.fs, preview.path)).map(journalPath);
      return {
        kind: "file",
        tool,
        sessionId,
        path,
        pre: null,
        ts,
        ...after,
        ...(created.length > 0 ? { createdDirs: created } : {}),
      };
    }
    // The preview carries the exact text the call replaces (the disk, or an earlier approved call of the batch).
    if (typeof preview.before === "string" && preview.omitted === undefined) {
      const data = Buffer.from(preview.before, "utf8");
      if (sha256(data) === preview.beforeHash) {
        return { kind: "file", tool, sessionId, path, pre: await this.deps.store.saveBlob(data), ts, ...after };
      }
    }
    const snapshot = await snapshotFile(this.deps.fs, preview.path);
    if (snapshot.kind === "content" && snapshot.hash === preview.beforeHash) {
      return { kind: "file", tool, sessionId, path, pre: await this.deps.store.saveBlob(snapshot.data), ts, ...after };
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
          // `durationMs` is present only when the tool's code ran. A blocked (denied), aborted or invalid call
          // changed nothing: whatever the file holds now is not the agent's doing.
          if (!event.isError) this.finish(event.toolCallId, pending, "succeeded");
          else if (event.durationMs !== undefined) this.finish(event.toolCallId, pending, "failedAfterRunning");
        } else if (SHELL_TOOLS.has(name) && !this.readOnlyShells.delete(event.toolCallId)) {
          this.noteShell(name, event.toolCallId);
        }
        return;
      }
      case "agent_settled":
        // Every call that ran has reported its end by now: what is still prepared never ran (Stop, abort).
        this.pending.clear();
        this.running.clear();
        this.readOnlyShells.clear();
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

  private finish(toolCallId: ToolCallId, pending: Pending, outcome: Outcome): void {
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
      // A call that failed after running (for example aborted right after writing) counts only when the file holds
      // exactly what it was going to write; any other content may be someone else's.
      if (outcome === "failedAfterRunning" && (post === undefined || post !== pending.afterHash)) return;
      // The call ran, but the file holds something else than what was approved: it changed between the approval
      // (when `pre` was saved) and the execution. The user may have saved it meanwhile, or an earlier call of the
      // batch to the same file failed, so `pre` is a state the call did not start from. Rewinding to it would drop
      // that other change without asking: the change is recorded as one that cannot be undone.
      const unexpected = post !== undefined && pending.afterHash !== undefined && post !== pending.afterHash;
      if (post === undefined || unexpected) {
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
      const record: Omit<FileChangeRecord, "seq"> & CreatedDirsField = {
        kind: pending.tool,
        path: pending.path,
        pre: pending.pre,
        postHash: post,
        sessionId: pending.sessionId,
        toolCallId,
        ts: pending.ts,
      };
      // Where the path really leads now: a rewind writes only while it still leads there (audit B-8).
      const real = await this.deps.fs.realPath?.(pending.path).catch(() => undefined);
      if (real !== undefined) record.real = real;
      if (pending.pre === null && pending.createdDirs !== undefined) record.createdDirs = pending.createdDirs;
      await this.append(record);
    });
  }
}
