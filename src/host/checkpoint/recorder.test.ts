import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHECKPOINT_LIMITS, type FileChangeRecord, isFileChange } from "@shared/checkpoint";
import { type GateFilePreview, HASH_ABSENT } from "@shared/protocol/bridge";
import type { PiEvent } from "@shared/protocol/pi-rpc";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../ports";
import { journalPath, nodeFileOps, sha256 } from "./files";
import { CheckpointRecorder } from "./recorder";
import { DiskCheckpointStore } from "./store";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

let root: string;
let work: string;
let store: DiskCheckpointStore;
let clock: number;
let enabled: boolean;
let recorder: CheckpointRecorder;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-cp-rec-"));
  work = path.join(root, "work");
  fs.mkdirSync(work);
  store = new DiskCheckpointStore({ dir: path.join(root, "store"), logger: quiet });
  clock = 1_000;
  enabled = true;
  recorder = new CheckpointRecorder({
    store,
    fs: nodeFileOps,
    logger: quiet,
    now: () => clock,
    sessionId: () => "s1",
    enabled: () => enabled,
  });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function preview(file: string, before: string | null, after: string): GateFilePreview {
  return {
    kind: "file",
    path: file,
    beforeHash: before === null ? HASH_ABSENT : sha256(Buffer.from(before)),
    ...(before !== null ? { before } : { before: null }),
    after,
  };
}

const ev = (event: Record<string, unknown>) => event as unknown as PiEvent;
const start = (id: string, name: string) =>
  ev({ type: "tool_execution_start", toolCallId: id, toolName: name, args: {} });
/** `ran`: the tool's code ran (Pi sets `durationMs`); a blocked, denied or aborted-before-running call has none. */
const end = (id: string, name: string, isError = false, ran = true) =>
  ev({
    type: "tool_execution_end",
    toolCallId: id,
    toolName: name,
    result: { content: [] },
    isError,
    ...(ran ? { durationMs: 3 } : {}),
  });
const user = (timestamp: number) => ev({ type: "message_start", message: { role: "user", content: "hi", timestamp } });

async function records() {
  await recorder.flushed();
  return store.records();
}

describe("CheckpointRecorder", () => {
  it("saves the previous content before the allow, and the result after the call ends", async () => {
    const file = path.join(work, "a.txt");
    fs.writeFileSync(file, "one\n");
    recorder.onEvent(user(500));
    recorder.onEvent(start("t1", "edit"));
    await recorder.beforeAllow({ toolCallId: "t1", tool: "edit", input: {}, preview: preview(file, "one\n", "two\n") });
    // The blob exists before the tool runs.
    expect(Buffer.from((await store.readBlob(sha256(Buffer.from("one\n")))) ?? []).toString()).toBe("one\n");
    fs.writeFileSync(file, "two\n");
    recorder.onEvent(end("t1", "edit"));
    const [record] = (await records()) as FileChangeRecord[];
    expect(record).toEqual({
      seq: 0,
      ts: 1_000,
      sessionId: "s1",
      toolCallId: "t1",
      kind: "edit",
      path: journalPath(file),
      pre: sha256(Buffer.from("one\n")),
      postHash: sha256(Buffer.from("two\n")),
      // Where the path really led (security audit B-8): a rewind writes only while it still leads there.
      real: fs.realpathSync(file),
    });
    // The result is kept as well, for showing the finished change.
    expect(await store.readBlob(sha256(Buffer.from("two\n")))).toBeDefined();
  });

  it("records a new file with pre null, and nothing for a call that changed nothing", async () => {
    const file = path.join(work, "new.txt");
    await recorder.beforeAllow({ toolCallId: "w1", tool: "write", input: {}, preview: preview(file, null, "x") });
    fs.writeFileSync(file, "x");
    recorder.onEvent(end("w1", "write"));
    const existing = path.join(work, "b.txt");
    fs.writeFileSync(existing, "same");
    await recorder.beforeAllow({
      toolCallId: "e1",
      tool: "edit",
      input: {},
      preview: preview(existing, "same", "other"),
    });
    recorder.onEvent(end("e1", "edit", true));
    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "write", pre: null, postHash: sha256(Buffer.from("x")) });
  });

  it("reads the disk when the preview left the content out, and marks files it cannot keep", async () => {
    const mid = path.join(work, "mid.txt");
    const content = "y".repeat(3 * 1024 * 1024); // over the 2 MiB preview limit, under the 5 MB checkpoint limit
    fs.writeFileSync(mid, content);
    await recorder.beforeAllow({
      toolCallId: "m1",
      tool: "edit",
      input: {},
      preview: { kind: "file", path: mid, beforeHash: sha256(Buffer.from(content)), omitted: "tooLarge" },
    });
    fs.writeFileSync(mid, "short");
    recorder.onEvent(end("m1", "edit"));

    const huge = path.join(work, "huge.txt");
    const hugeContent = Buffer.alloc(CHECKPOINT_LIMITS.maxFileBytes + 1, 0x61);
    fs.writeFileSync(huge, hugeContent);
    await recorder.beforeAllow({
      toolCallId: "h1",
      tool: "write",
      input: {},
      preview: { kind: "file", path: huge, beforeHash: sha256(hugeContent), omitted: "tooLarge" },
    });
    recorder.onEvent(end("h1", "write"));
    const list = await records();
    expect(list[0]).toMatchObject({ kind: "edit", pre: sha256(Buffer.from(content)) });
    expect(list[1]).toMatchObject({ kind: "untracked", cause: "tooLarge", tool: "write", path: journalPath(huge) });
  });

  it("writes one shell marker per user turn, and nothing while checkpoints are off", async () => {
    recorder.onEvent(user(900));
    recorder.onEvent(start("b1", "bash"));
    recorder.onEvent(end("b1", "bash"));
    recorder.onEvent(start("b2", "bash"));
    recorder.onEvent(end("b2", "bash"));
    clock = 2_000;
    recorder.onEvent(user(1_500));
    recorder.noteShell("bash");
    recorder.noteShell("bash");
    enabled = false;
    clock = 3_000;
    recorder.onEvent(user(2_500));
    recorder.noteShell("bash");
    await recorder.beforeAllow({
      toolCallId: "e9",
      tool: "edit",
      input: {},
      preview: preview(path.join(work, "c.txt"), null, "z"),
    });
    recorder.onEvent(end("e9", "edit"));
    const list = await records();
    expect(list.map((r) => [r.kind, r.ts, r.toolCallId])).toEqual([
      ["untracked", 1_000, "b1"],
      ["untracked", 2_000, "shell:2000"],
    ]);
    expect(list.some(isFileChange)).toBe(false);
  });

  it("a shell call the policy allowed as read-only leaves no marker; the next shell call of the turn still does", async () => {
    recorder.onEvent(user(900));
    recorder.noteReadOnlyShell("r1");
    recorder.onEvent(start("r1", "bash"));
    recorder.onEvent(end("r1", "bash"));
    expect(await records()).toEqual([]);
    recorder.onEvent(start("b1", "bash"));
    recorder.onEvent(end("b1", "bash"));
    expect((await records()).map((r) => [r.kind, r.toolCallId])).toEqual([["untracked", "b1"]]);
  });

  it("checks allowed calls that never ended when the run settles (aborted)", async () => {
    const file = path.join(work, "d.txt");
    fs.writeFileSync(file, "keep");
    await recorder.beforeAllow({ toolCallId: "x1", tool: "edit", input: {}, preview: preview(file, "keep", "lost") });
    recorder.onEvent(ev({ type: "agent_settled" }));
    expect(await records()).toEqual([]);
  });
});

describe("CheckpointRecorder: only calls that really ran are recorded (F1)", () => {
  const gate = (id: string, file: string, before: string | null, after: string) => ({
    toolCallId: id,
    tool: "edit",
    input: {},
    preview: preview(file, before, after),
  });

  it("drops the snapshot of a re-issued gate: the user's own edit is never recorded as the agent's", async () => {
    const file = path.join(work, "app.txt");
    fs.writeFileSync(file, "one\n");
    // Allow rev 0, but the user changed the file meanwhile: the bridge re-issues the gate, and the user denies it.
    fs.writeFileSync(file, "one\nuser line\n");
    await recorder.beforeAllow(gate("ed1", file, "one\n", "ONE\n"));
    recorder.discard("ed1"); // the re-issued gate arrived
    recorder.onEvent(end("ed1", "edit", true, false)); // blocked: never ran
    expect(await records()).toEqual([]);

    // Without the re-issue hook, the blocked end alone is enough.
    await recorder.beforeAllow(gate("ed2", file, "one\n", "ONE\n"));
    recorder.onEvent(end("ed2", "edit", true, false));
    expect(await records()).toEqual([]);
  });

  it("re-allowing a re-issued gate snapshots the file again, with the user's change", async () => {
    const file = path.join(work, "app.txt");
    fs.writeFileSync(file, "one\n");
    await recorder.beforeAllow(gate("ed1", file, "one\n", "ONE\n"));
    fs.writeFileSync(file, "one\nuser line\n");
    recorder.discard("ed1");
    await recorder.beforeAllow(gate("ed1", file, "one\nuser line\n", "ONE\nuser line\n"));
    fs.writeFileSync(file, "ONE\nuser line\n");
    recorder.onEvent(end("ed1", "edit"));
    const [record] = (await records()) as FileChangeRecord[];
    expect(record).toMatchObject({ pre: sha256(Buffer.from("one\nuser line\n")) });
  });

  it("keeps nothing when the gate went away while the file was being saved (Stop)", async () => {
    const file = path.join(work, "s.txt");
    fs.writeFileSync(file, "base\n");
    let live = true;
    const saving = recorder.beforeAllow(gate("st1", file, "base\n", "agent\n"), () => live);
    live = false; // Stop: the bridge denied the gate before the allow could be sent
    await saving;
    fs.writeFileSync(file, "base\nthe user typed this\n");
    recorder.onEvent(end("st1", "edit")); // an unrelated call that reuses the id (low-entropy ids)
    expect(await records()).toEqual([]);
  });

  it("forgets every prepared call when the process exits", async () => {
    const file = path.join(work, "p.txt");
    fs.writeFileSync(file, "base\n");
    await recorder.beforeAllow(gate("call_0", file, "base\n", "agent\n"));
    recorder.reset();
    fs.writeFileSync(file, "user\n");
    recorder.onEvent(end("call_0", "edit"));
    expect(await records()).toEqual([]);
  });

  it("a call that failed after running counts only when the file holds exactly what it was going to write", async () => {
    const a = path.join(work, "a.txt");
    const b = path.join(work, "b.txt");
    fs.writeFileSync(a, "a\n");
    fs.writeFileSync(b, "b\n");
    await recorder.beforeAllow(gate("x1", a, "a\n", "A\n"));
    await recorder.beforeAllow(gate("x2", b, "b\n", "B\n"));
    fs.writeFileSync(a, "A\n"); // written, then "Operation aborted"
    fs.writeFileSync(b, "b\nby the user\n"); // not written by the call
    recorder.onEvent(end("x1", "edit", true));
    recorder.onEvent(end("x2", "edit", true));
    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ toolCallId: "x1", postHash: sha256(Buffer.from("A\n")) });
  });

  it("records the folders a new file's write creates", async () => {
    const file = path.join(work, "new/deep/x.ts");
    await recorder.beforeAllow({ toolCallId: "w1", tool: "write", input: {}, preview: preview(file, null, "x") });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
    recorder.onEvent(end("w1", "write"));
    const [record] = await records();
    expect(record).toMatchObject({
      kind: "write",
      pre: null,
      createdDirs: [journalPath(path.join(work, "new/deep")), journalPath(path.join(work, "new"))],
    });
  });
});

describe("CheckpointRecorder: a file changed between the approval and the execution", () => {
  const gate = (id: string, file: string, before: string | null, after: string) => ({
    toolCallId: id,
    tool: "edit",
    input: {},
    preview: preview(file, before, after),
  });

  it("records the call as untracked when the user saved the file before it ran", async () => {
    const file = path.join(work, "a.txt");
    fs.writeFileSync(file, "line1\nline2\n");
    await recorder.beforeAllow(gate("t1", file, "line1\nline2\n", "line1\nAGENT\n"));
    fs.writeFileSync(file, "USER\nline2\n"); // the user saves while the next gate of the batch waits
    fs.writeFileSync(file, "USER\nAGENT\n"); // Pi applies the edit on top of it
    recorder.onEvent(end("t1", "edit"));
    expect(await records()).toEqual([
      {
        seq: 0,
        ts: 1_000,
        sessionId: "s1",
        toolCallId: "t1",
        kind: "untracked",
        cause: "tool",
        tool: "edit",
        path: journalPath(file),
      },
    ]);
  });

  it("records the second of two edits to one file as untracked when the first failed", async () => {
    const file = path.join(work, "b.txt");
    fs.writeFileSync(file, "a\nb\n");
    // The second preview starts from the first call's result (the bridge's overlay).
    await recorder.beforeAllow(gate("t1", file, "a\nb\n", "A\nb\n"));
    await recorder.beforeAllow(gate("t2", file, "A\nb\n", "A\nB\n"));
    recorder.onEvent(end("t1", "edit", true)); // failed: the file still holds "a\nb\n"
    fs.writeFileSync(file, "a\nB\n"); // the second edit still applies
    recorder.onEvent(end("t2", "edit"));
    const list = await records();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "untracked", toolCallId: "t2", path: journalPath(file) });
  });

  it("expects the user's version when the allow carried one", async () => {
    const bom = String.fromCharCode(0xfeff);
    const file = path.join(work, "c.txt");
    const before = `${bom}one\r\ntwo\r\n`;
    fs.writeFileSync(file, before);
    // The editor shows the text without the byte order mark and gives it back as typed.
    await recorder.beforeAllow(gate("t1", file, before, `${bom}ONE\r\ntwo\r\n`), undefined, { content: "mine\ntwo\n" });
    fs.writeFileSync(file, `${bom}mine\r\ntwo\r\n`); // what Pi's edit tool writes for one whole-text replacement
    recorder.onEvent(end("t1", "edit"));
    const written = path.join(work, "d.txt");
    await recorder.beforeAllow(
      { toolCallId: "w1", tool: "write", input: {}, preview: preview(written, null, "agent") },
      undefined,
      { content: "user" },
    );
    fs.writeFileSync(written, "user");
    recorder.onEvent(end("w1", "write"));
    const list = await records();
    expect(list.map((r) => [r.kind, r.toolCallId])).toEqual([
      ["edit", "t1"],
      ["write", "w1"],
    ]);
    expect(list[0]).toMatchObject({
      pre: sha256(Buffer.from(before)),
      postHash: sha256(Buffer.from(`${bom}mine\r\ntwo\r\n`)),
    });
  });
});
