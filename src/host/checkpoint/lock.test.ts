import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JournalRecord } from "@shared/checkpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../ports";
import { withFileLock } from "./lock";
import { DiskCheckpointStore } from "./store";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-cp-lock-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function edit(seq: number, ts: number, sessionId = "s1"): JournalRecord {
  return { seq, ts, sessionId, toolCallId: `t${ts}`, kind: "edit", path: "/w/a.txt", pre: null, postHash: null };
}

describe("withFileLock", () => {
  it("runs one holder at a time and removes the lock afterwards", async () => {
    const file = path.join(dir, "sub", "x.lock");
    let inside = 0;
    let most = 0;
    const work = async () => {
      inside += 1;
      most = Math.max(most, inside);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inside -= 1;
    };
    await Promise.all(Array.from({ length: 5 }, () => withFileLock(file, work, { retryMs: 2 })));
    expect(most).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("takes over a lock its holder stopped refreshing", async () => {
    const file = path.join(dir, "x.lock");
    fs.writeFileSync(file, "someone who crashed");
    const old = (Date.now() - 60_000) / 1000;
    fs.utimesSync(file, old, old);
    expect(await withFileLock(file, async () => "ran", { staleMs: 1_000, waitMs: 5_000 })).toBe("ran");
    expect(fs.existsSync(file)).toBe(false);
  });

  it("goes ahead without the lock when a live holder keeps it too long", async () => {
    const file = path.join(dir, "x.lock");
    fs.writeFileSync(file, "another window");
    let timedOut = false;
    const result = await withFileLock(file, async () => "ran", {
      staleMs: 60_000,
      waitMs: 50,
      retryMs: 5,
      onTimeout: () => {
        timedOut = true;
      },
    });
    expect(result).toBe("ran");
    expect(timedOut).toBe(true);
    // Not ours: left in place.
    expect(fs.readFileSync(file, "utf8")).toBe("another window");
  });
});

describe("DiskCheckpointStore across windows", () => {
  it("never gives two records the same seq when two windows append at once", async () => {
    const a = new DiskCheckpointStore({ dir, logger: quiet });
    const b = new DiskCheckpointStore({ dir, logger: quiet });
    const writes: Promise<JournalRecord[]>[] = [];
    for (let i = 0; i < 10; i++) {
      writes.push(a.append((seq) => [edit(seq, 1_000 + i, "a")]));
      writes.push(b.append((seq) => [edit(seq, 2_000 + i, "b")]));
    }
    await Promise.all(writes);
    const seqs = (await new DiskCheckpointStore({ dir, logger: quiet }).records()).map((r) => r.seq);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("does not lose a record another window appends while this one collects", async () => {
    const now = 100 * DAY;
    const collector = new DiskCheckpointStore({ dir, logger: quiet, now: () => now });
    const other = new DiskCheckpointStore({ dir, logger: quiet, now: () => now });
    await collector.append((seq) => [edit(seq, now - 40 * DAY), edit(seq + 1, now - DAY)]);
    const appends: Promise<JournalRecord[]>[] = [];
    const collecting = collector.gc({ maxAgeDays: 30 });
    for (let i = 0; i < 5; i++) appends.push(other.append((seq) => [edit(seq, now - 10 + i, "other")]));
    await Promise.all([collecting, ...appends]);
    const records = await new DiskCheckpointStore({ dir, logger: quiet }).records();
    expect(records.filter((r) => r.sessionId === "other")).toHaveLength(5);
    expect(records.some((r) => r.ts === now - 40 * DAY)).toBe(false);
    expect(new Set(records.map((r) => r.seq)).size).toBe(records.length);
  });
});
