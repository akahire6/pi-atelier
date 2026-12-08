import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { blobRelativePath, type JournalRecord } from "@shared/checkpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../ports";
import { sha256 } from "./files";
import { createCheckpointService, cwdHash } from "./service";
import { DiskCheckpointStore } from "./store";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-cp-store-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function edit(seq: number, ts: number, extra: Partial<JournalRecord> = {}): JournalRecord {
  return {
    seq,
    ts,
    sessionId: "s1",
    toolCallId: `t${seq}`,
    kind: "edit",
    path: "/w/a.txt",
    pre: null,
    postHash: null,
    ...extra,
  } as JournalRecord;
}

describe("DiskCheckpointStore", () => {
  it("stores blobs gzip-compressed under their SHA-256, once", async () => {
    const store = new DiskCheckpointStore({ dir, logger: quiet });
    const data = Buffer.from("hello\nworld\n".repeat(100));
    const hash = await store.saveBlob(data);
    expect(hash).toBe(sha256(data));
    const file = path.join(dir, ...blobRelativePath(hash).split("/"));
    expect(gunzipSync(fs.readFileSync(file)).equals(data)).toBe(true);
    expect(fs.statSync(file).size).toBeLessThan(data.length);
    // Saved again: not rewritten, only marked as used now.
    const old = (Date.now() - 3 * DAY) / 1000;
    fs.utimesSync(file, old, old);
    const ino = fs.statSync(file).ino;
    expect(await store.saveBlob(data)).toBe(hash);
    expect(fs.statSync(file).ino).toBe(ino);
    expect(fs.statSync(file).mtimeMs).toBeGreaterThan(Date.now() - DAY);
    expect(Buffer.from((await store.readBlob(hash)) ?? []).equals(data)).toBe(true);
    // A damaged blob reads as missing rather than as wrong content.
    fs.writeFileSync(file, Buffer.from("not gzip"));
    expect(await store.readBlob(hash)).toBeUndefined();
    expect(await store.readBlob("0".repeat(64))).toBeUndefined();
  });

  it("numbers appended records and sees what another store (another window) appended", async () => {
    const a = new DiskCheckpointStore({ dir, logger: quiet });
    const b = new DiskCheckpointStore({ dir, logger: quiet });
    let changes = 0;
    a.onDidChange(() => changes++);
    const first = await a.append((seq) => [edit(seq, 1), edit(seq + 1, 2)]);
    expect(first.map((r) => r.seq)).toEqual([0, 1]);
    const second = await b.append((seq) => [edit(seq, 3)]);
    expect(second.map((r) => r.seq)).toEqual([2]);
    expect((await a.records()).map((r) => r.seq)).toEqual([0, 1, 2]);
    expect(a.cachedRecords()).toHaveLength(3);
    expect(changes).toBeGreaterThanOrEqual(2);
    // Invalid records are refused before anything is written.
    await expect(a.append((seq) => [{ ...edit(seq, 4), path: "" } as JournalRecord])).rejects.toThrow(/valid/);
    expect((await b.records()).length).toBe(3);
  });

  it("skips a torn last line and keeps appending after it", async () => {
    const store = new DiskCheckpointStore({ dir, logger: quiet });
    await store.append((seq) => [edit(seq, 1)]);
    fs.appendFileSync(path.join(dir, "journal.jsonl"), '{"seq":1,"ts":2,"sess');
    await store.append((seq) => [edit(seq, 3)]);
    const records = await new DiskCheckpointStore({ dir, logger: quiet }).records();
    expect(records.map((r) => r.ts)).toEqual([1, 3]);
  });

  it("collects old records and the blobs nobody refers to, keeping young blobs", async () => {
    let now = 100 * DAY;
    const store = new DiskCheckpointStore({ dir, logger: quiet, now: () => now });
    const oldPre = await store.saveBlob(Buffer.from("old before"));
    const oldPost = await store.saveBlob(Buffer.from("old after"));
    const keptPre = await store.saveBlob(Buffer.from("kept before"));
    const keptPost = await store.saveBlob(Buffer.from("kept after"));
    await store.append((seq) => [
      edit(seq, now - 40 * DAY, { pre: oldPre, postHash: oldPost }),
      edit(seq + 1, now - 1 * DAY, { pre: keptPre, postHash: keptPost }),
    ]);
    // Blobs written just now are protected for an hour (a record may still be on its way).
    let result = await store.gc();
    expect(result).toMatchObject({ droppedRecords: 1, removedBlobs: 0 });
    expect((await store.records()).map((r) => r.seq)).toEqual([1]);

    now += 2 * 60 * 60 * 1000;
    const touch = (hash: string, ms: number) => {
      const file = path.join(dir, ...blobRelativePath(hash).split("/"));
      fs.utimesSync(file, ms / 1000, ms / 1000);
    };
    for (const hash of [oldPre, oldPost, keptPre, keptPost]) touch(hash, now - 2 * 60 * 60 * 1000);
    result = await store.gc();
    expect(result.removedBlobs).toBe(2);
    expect(await store.readBlob(oldPre)).toBeUndefined();
    expect(await store.readBlob(oldPost)).toBeUndefined();
    // Both sides of a kept change stay: finished edits can still be shown as diffs.
    expect(await store.readBlob(keptPre)).toBeDefined();
    expect(await store.readBlob(keptPost)).toBeDefined();
    // Another store on the same folder notices the rewrite.
    expect((await new DiskCheckpointStore({ dir, logger: quiet }).records()).map((r) => r.seq)).toEqual([1]);
  });

  it("keeps an old blob that a new change saved again, even when its old record is collected", async () => {
    const now = Date.now();
    const store = new DiskCheckpointStore({ dir, logger: quiet, now: () => now });
    const content = Buffer.from("stable content\n");
    const hash = await store.saveBlob(content);
    await store.append((seq) => [edit(seq, now - 40 * DAY, { pre: hash })]);
    const file = path.join(dir, ...blobRelativePath(hash).split("/"));
    fs.utimesSync(file, (now - 40 * DAY) / 1000, (now - 40 * DAY) / 1000);
    // A chat saves the same content before an edit it is about to allow; its record comes when the call ends.
    expect(await store.saveBlob(content)).toBe(hash);
    const result = await store.gc({ maxAgeDays: 30 });
    expect(result).toMatchObject({ droppedRecords: 1, removedBlobs: 0 });
    expect(await store.readBlob(hash)).toBeDefined();
  });

  it("drops the oldest records first to respect the size cap, and records of deleted sessions", async () => {
    const now = 10 * DAY;
    const store = new DiskCheckpointStore({ dir, logger: quiet, now: () => now });
    // Random bytes do not compress: each blob is a little over 1000 bytes on disk.
    const blobs: string[] = [];
    for (let i = 0; i < 4; i++) blobs.push(await store.saveBlob(randomBytes(1000)));
    await store.append((seq) =>
      blobs.map((pre, i) => edit(seq + i, now - (4 - i) * 1000, { pre, sessionId: i === 2 ? "gone" : "s1" })),
    );
    const result = await store.gc({ liveSessionIds: new Set(["s1"]), maxTotalBytes: 2500 });
    // "gone" is dropped as orphaned; of the rest only the two newest fit in 2500 bytes.
    expect((await store.records()).map((r) => r.seq)).toEqual([1, 3]);
    expect(result.droppedRecords).toBe(2);
  });
});

describe("createCheckpointService", () => {
  it("gives every chat in a folder the same store, under the folder's hash", () => {
    const service = createCheckpointService({ storageDir: dir, logger: quiet, gcDelayMs: -1 });
    const a = service.forCwd("/work/app");
    expect(service.forCwd("/work/app")).toBe(a);
    expect(service.forCwd("/work/other")).not.toBe(a);
    expect(service.dirFor("/work/app")).toBe(path.join(dir, "checkpoints", cwdHash("/work/app")));
    expect(cwdHash("/work/app")).toMatch(/^[0-9a-f]{16}$/);
    service.dispose();
  });

  it("collects the records of deleted sessions, keeping existing ones and sessions that wrote recently", async () => {
    const now = 20 * DAY;
    const asked: string[] = [];
    let live: ReadonlySet<string> | undefined = new Set(["kept"]);
    const service = createCheckpointService({
      storageDir: dir,
      logger: quiet,
      now: () => now,
      gcDelayMs: 1,
      liveSessionIds: async (cwd) => {
        asked.push(cwd);
        return live;
      },
    });
    const store = new DiskCheckpointStore({ dir: service.dirFor("/work/app"), logger: quiet, now: () => now });
    await store.append((seq) => [
      edit(seq, now - 2 * DAY, { sessionId: "kept" }),
      edit(seq + 1, now - 2 * DAY, { sessionId: "deleted" }),
      // No file yet (another window, a chat that just started): too recent to be called deleted.
      edit(seq + 2, now - 60_000, { sessionId: "new" }),
    ]);
    service.forCwd("/work/app");
    await until(() => asked.length > 0);
    await until(async () => (await store.records()).length === 2);
    expect((await store.records()).map((r) => r.sessionId)).toEqual(["kept", "new"]);
    service.dispose();

    // Unknown (the session folder could not be read): every session's records stay.
    live = undefined;
    const again = createCheckpointService({
      storageDir: dir,
      logger: quiet,
      now: () => now + 2 * DAY,
      gcDelayMs: 1,
      liveSessionIds: async () => live,
    });
    again.forCwd("/work/app");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await store.records()).map((r) => r.sessionId)).toEqual(["kept", "new"]);
    again.dispose();
  });
});

describe("checkpoint garbage collection over time", () => {
  it("sweeps the stores of folders this window never opens, once a day across windows", async () => {
    const now = 100 * DAY;
    const service = createCheckpointService({ storageDir: dir, logger: quiet, now: () => now, gcDelayMs: -1 });
    const forgotten = new DiskCheckpointStore({ dir: service.dirFor("/work/gone"), logger: quiet, now: () => now });
    await forgotten.append((seq) => [edit(seq, now - 40 * DAY), edit(seq + 1, now - DAY)]);
    await service.sweep();
    expect((await forgotten.records()).map((r) => r.seq)).toEqual([1]);

    // Another window starts within the day: no second sweep.
    await forgotten.append((seq) => [edit(seq, now - 50 * DAY)]);
    const other = createCheckpointService({ storageDir: dir, logger: quiet, now: () => now, gcDelayMs: -1 });
    await other.sweep();
    expect((await forgotten.records()).map((r) => r.seq)).toEqual([1, 2]);
    // A day later it runs again.
    const marker = path.join(dir, "checkpoints", ".last-sweep");
    const yesterday = (Date.now() - 2 * DAY) / 1000;
    fs.utimesSync(marker, yesterday, yesterday);
    await other.sweep();
    expect((await forgotten.records()).map((r) => r.seq)).toEqual([1]);
    service.dispose();
    other.dispose();
  });

  it("collects a store in use again after the interval", async () => {
    let now = 100 * DAY;
    const service = createCheckpointService({
      storageDir: dir,
      logger: quiet,
      now: () => now,
      gcDelayMs: 1,
      gcIntervalMs: 20,
    });
    const store = service.forCwd("/work/app");
    await store.append((seq) => [edit(seq, now - DAY)]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await store.records()).toHaveLength(1);
    now += 40 * DAY; // the window stayed open for weeks
    await until(async () => (await store.records()).length === 0);
    service.dispose();
  });
});

describe.skipIf(process.platform === "win32")("checkpoint permissions (they can hold .env contents)", () => {
  const mode = (p: string) => fs.statSync(p).mode & 0o777;

  it("creates folders 0700 and the journal and blobs 0600", async () => {
    const storeDir = path.join(dir, "checkpoints", "abc");
    const store = new DiskCheckpointStore({ dir: storeDir, logger: quiet });
    const hash = await store.saveBlob(Buffer.from("SECRET=1\n"));
    await store.append((seq) => [edit(seq, 1)]);
    expect(mode(path.join(dir, "checkpoints"))).toBe(0o700);
    expect(mode(storeDir)).toBe(0o700);
    expect(mode(path.join(storeDir, "blobs"))).toBe(0o700);
    expect(mode(path.dirname(path.join(storeDir, blobRelativePath(hash))))).toBe(0o700);
    expect(mode(path.join(storeDir, blobRelativePath(hash)))).toBe(0o600);
    expect(mode(path.join(storeDir, "journal.jsonl"))).toBe(0o600);
  });

  it("makes the stores of earlier versions private when the service starts", async () => {
    const storeDir = path.join(dir, "checkpoints", "old");
    const store = new DiskCheckpointStore({ dir: storeDir, logger: quiet });
    const hash = await store.saveBlob(Buffer.from("TOKEN=abc\n"));
    await store.append((seq) => [edit(seq, 1)]);
    const blob = path.join(storeDir, blobRelativePath(hash));
    const journal = path.join(storeDir, "journal.jsonl");
    for (const p of [path.join(dir, "checkpoints"), storeDir, path.join(storeDir, "blobs"), path.dirname(blob)]) {
      fs.chmodSync(p, 0o755);
    }
    fs.chmodSync(blob, 0o644);
    fs.chmodSync(journal, 0o644);

    const service = createCheckpointService({ storageDir: dir, logger: quiet, gcDelayMs: -1 });
    await until(() => mode(journal) === 0o600 && mode(blob) === 0o600);
    expect(mode(path.join(dir, "checkpoints"))).toBe(0o700);
    expect(mode(storeDir)).toBe(0o700);
    expect(mode(path.join(storeDir, "blobs"))).toBe(0o700);
    expect(mode(path.dirname(blob))).toBe(0o700);
    service.dispose();
  });
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
