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
const end = (id: string, name: string, isError = false) =>
  ev({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [] }, isError });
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

  it("checks allowed calls that never ended when the run settles (aborted)", async () => {
    const file = path.join(work, "d.txt");
    fs.writeFileSync(file, "keep");
    await recorder.beforeAllow({ toolCallId: "x1", tool: "edit", input: {}, preview: preview(file, "keep", "lost") });
    recorder.onEvent(ev({ type: "agent_settled" }));
    expect(await records()).toEqual([]);
  });
});
