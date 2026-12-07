import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JournalRecord } from "@shared/checkpoint";
import { describe, expect, it, vi } from "vitest";
import { nodeFileOps, sha256 } from "./files";
import { MemoryCheckpointStore, memoryCheckpointService } from "./memoryStore";
import { CheckpointRecorder } from "./recorder";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function untracked(seq: number): JournalRecord {
  return { seq, kind: "untracked", cause: "shell", tool: "bash", sessionId: "s1", toolCallId: `c${seq}`, ts: seq };
}

describe("MemoryCheckpointStore", () => {
  it("appends records with consecutive seq numbers and tells listeners", async () => {
    const store = new MemoryCheckpointStore({ logger: silent });
    const changed = vi.fn();
    store.onDidChange(changed);
    await store.append((seq) => [untracked(seq), untracked(seq + 1)]);
    await store.append((seq) => [untracked(seq)]);
    expect((await store.records()).map((record) => record.seq)).toEqual([0, 1, 2]);
    expect(store.cachedRecords()).toHaveLength(3);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("refuses an invalid record and keeps nothing of that append", async () => {
    const store = new MemoryCheckpointStore({ logger: silent });
    await expect(store.append(() => [{ seq: 0, kind: "nonsense" } as unknown as JournalRecord])).rejects.toThrow();
    expect(store.cachedRecords()).toEqual([]);
  });

  it("keeps blobs by hash, as copies", async () => {
    const store = new MemoryCheckpointStore({ logger: silent });
    const data = new TextEncoder().encode("hello");
    const hash = await store.saveBlob(data);
    expect(hash).toBe(sha256(data));
    data[0] = 0;
    expect(new TextDecoder().decode(await store.readBlob(hash))).toBe("hello");
    expect(await store.readBlob("0".repeat(64))).toBeUndefined();
    // The same content twice costs nothing more.
    await store.saveBlob(new TextEncoder().encode("hello"));
    expect(store.size).toBe(5);
  });

  it.each([
    { cap: 8, kind: "untracked" },
    { cap: 1024, kind: "write" },
  ])("with a cap of $cap bytes, the recorder keeps a write as $kind", async ({ cap, kind }) => {
    const store = new MemoryCheckpointStore({ logger: silent, maxBytes: cap });
    await store.saveBlob(new TextEncoder().encode("12345"));
    if (cap === 8) await expect(store.saveBlob(new TextEncoder().encode("67890"))).rejects.toThrow(/full/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-cp-mem-"));
    try {
      const file = path.join(dir, "a.txt");
      const before = "abcdefghij";
      fs.writeFileSync(file, before);
      const recorder = new CheckpointRecorder({
        store,
        fs: nodeFileOps,
        logger: silent,
        now: () => 10,
        sessionId: () => "s1",
        enabled: () => true,
      });
      await recorder.beforeAllow({
        toolCallId: "e1",
        tool: "write",
        input: { path: file, content: "x" },
        preview: { path: file, before, beforeHash: sha256(Buffer.from(before, "utf8")), after: "x" },
      } as never);
      recorder.onEvent({ type: "tool_execution_start", toolCallId: "e1", toolName: "write", args: {} } as never);
      fs.writeFileSync(file, "x");
      recorder.onEvent({ type: "tool_execution_end", toolCallId: "e1", toolName: "write", isError: false } as never);
      await vi.waitFor(() => expect(store.cachedRecords()).toHaveLength(1));
      expect(store.cachedRecords()[0]).toMatchObject({ kind });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forgets everything on clear", async () => {
    const store = new MemoryCheckpointStore({ logger: silent });
    await store.saveBlob(new TextEncoder().encode("x"));
    await store.append((seq) => [untracked(seq)]);
    store.clear();
    expect(store.cachedRecords()).toEqual([]);
    expect(store.size).toBe(0);
  });

  it("is the store of every folder in its service", () => {
    const store = new MemoryCheckpointStore({ logger: silent });
    const service = memoryCheckpointService(store);
    expect(service.forCwd("/a")).toBe(store);
    expect(service.forCwd("/b")).toBe(store);
  });
});
