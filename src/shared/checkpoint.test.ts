import { describe, expect, it } from "vitest";
import {
  type BlobHash,
  blobRelativePath,
  buildRestoreRecords,
  CHECKPOINT_LIMITS,
  detectConflicts,
  type FileChangeRecord,
  isBlobHash,
  isJournalRecord,
  type JournalRecord,
  nextSeq,
  parseJournal,
  planGc,
  planRestore,
  recordsForTurn,
  referencedBlobs,
  resolveRestoreStart,
  restoreToolCallId,
  serializeJournalRecord,
  turnHasUntrackedChanges,
  type UntrackedRecord,
} from "./checkpoint";

/** Distinct, valid-looking SHA-256 values. */
const H = (digit: string): BlobHash => digit.repeat(64);
const A = H("a");
const B = H("b");
const C = H("c");
const D = H("d");
const E = H("e");
const F = H("f");

const DAY = 24 * 60 * 60 * 1000;

function change(
  seq: number,
  path: string,
  pre: BlobHash | null,
  postHash: BlobHash | null,
  extra: Partial<FileChangeRecord> = {},
): FileChangeRecord {
  return {
    seq,
    ts: 1000 + seq,
    sessionId: "s1",
    toolCallId: `call-${seq}`,
    kind: "edit",
    path,
    pre,
    postHash,
    ...extra,
  };
}

function untracked(seq: number, extra: Partial<UntrackedRecord> = {}): UntrackedRecord {
  return {
    seq,
    ts: 1000 + seq,
    sessionId: "s1",
    toolCallId: `call-${seq}`,
    kind: "untracked",
    cause: "shell",
    tool: "bash",
    ...extra,
  };
}

describe("planRestore", () => {
  it("treats two spellings of one path as one file when the path key says so", () => {
    const journal = [change(0, "/w/Src/A.ts", A, B), change(1, "/w/src/a.ts", B, C)];
    // Compared as written, the two records look like two files, each restored on its own.
    expect(planRestore(journal, { sessionId: "s1", fromSeq: 0 }).steps).toHaveLength(2);
    const plan = planRestore(journal, { sessionId: "s1", fromSeq: 0 }, { pathKey: (p) => p.toLowerCase() });
    expect(plan.steps).toEqual([
      { path: "/w/src/a.ts", restoreTo: A, expectedCurrentHash: C, undoes: [1, 0], otherSessions: [] },
    ]);
  });

  it("restores every file a turn touched, most recently changed first", () => {
    const journal: JournalRecord[] = [
      change(0, "/ws/a.ts", A, B, { userEntryId: "u1" }),
      change(1, "/ws/new.ts", null, C, { kind: "write", userEntryId: "u1" }),
    ];
    const plan = planRestore(journal, { sessionId: "s1", userEntryId: "u1" });
    expect(plan.fromSeq).toBe(0);
    expect(plan.steps).toEqual([
      { path: "/ws/new.ts", restoreTo: null, expectedCurrentHash: C, undoes: [1], otherSessions: [] },
      { path: "/ws/a.ts", restoreTo: A, expectedCurrentHash: B, undoes: [0], otherSessions: [] },
    ]);
    expect(plan.untracked).toEqual([]);
  });

  it("uses the oldest undone change of a file for its content and the newest for the expected state", () => {
    const journal = [
      change(0, "/ws/a.ts", A, B, { userEntryId: "u1" }),
      change(1, "/ws/a.ts", B, C, { userEntryId: "u2" }),
      change(2, "/ws/a.ts", C, D, { userEntryId: "u2" }),
    ];
    expect(planRestore(journal, { sessionId: "s1", userEntryId: "u2" }).steps).toEqual([
      { path: "/ws/a.ts", restoreTo: B, expectedCurrentHash: D, undoes: [2, 1], otherSessions: [] },
    ]);
    expect(planRestore(journal, { sessionId: "s1", userEntryId: "u1" }).steps).toEqual([
      { path: "/ws/a.ts", restoreTo: A, expectedCurrentHash: D, undoes: [2, 1, 0], otherSessions: [] },
    ]);
    expect(planRestore(journal, { sessionId: "s1", fromSeq: 2 }).steps[0]?.restoreTo).toBe(C);
  });

  it("deletes a file that was created after the target, even if it was edited again", () => {
    const journal = [
      change(0, "/ws/gen.ts", null, A, { kind: "write", userEntryId: "u1" }),
      change(1, "/ws/gen.ts", A, B, { userEntryId: "u2" }),
    ];
    expect(planRestore(journal, { sessionId: "s1", userEntryId: "u1" }).steps).toEqual([
      { path: "/ws/gen.ts", restoreTo: null, expectedCurrentHash: B, undoes: [1, 0], otherSessions: [] },
    ]);
    // Rewinding only the second turn keeps the file, with its first content.
    expect(planRestore(journal, { sessionId: "s1", userEntryId: "u2" }).steps[0]?.restoreTo).toBe(A);
  });

  it("ignores physical order of the input array", () => {
    const journal = [change(2, "/ws/a.ts", C, D), change(0, "/ws/a.ts", A, B), change(1, "/ws/a.ts", B, C)];
    expect(planRestore(journal, { sessionId: "s1", fromSeq: 0 }).steps[0]).toMatchObject({
      restoreTo: A,
      expectedCurrentHash: D,
      undoes: [2, 1, 0],
    });
  });

  describe("interleaved sessions", () => {
    const journal = [
      change(0, "/ws/shared.ts", A, B, { sessionId: "s1", userEntryId: "u1" }),
      change(1, "/ws/shared.ts", B, C, { sessionId: "s2", userEntryId: "x1" }),
      change(2, "/ws/theirs.ts", null, D, { sessionId: "s2", userEntryId: "x1", kind: "write" }),
      change(3, "/ws/mine.ts", E, F, { sessionId: "s1", userEntryId: "u1" }),
    ];

    it("by default undoes only this session's changes and names the sessions it would overwrite", () => {
      const plan = planRestore(journal, { sessionId: "s1", userEntryId: "u1" });
      expect(plan.steps).toEqual([
        { path: "/ws/mine.ts", restoreTo: E, expectedCurrentHash: F, undoes: [3], otherSessions: [] },
        // The file currently holds s2's result (C); restoring A discards s2's edit as well.
        { path: "/ws/shared.ts", restoreTo: A, expectedCurrentHash: C, undoes: [0], otherSessions: ["s2"] },
      ]);
    });

    it("resolves the user entry within the right session", () => {
      const plan = planRestore(journal, { sessionId: "s2", userEntryId: "x1" });
      expect(plan.fromSeq).toBe(1);
      expect(plan.steps.map((s) => s.path)).toEqual(["/ws/theirs.ts", "/ws/shared.ts"]);
      expect(plan.steps[1]).toMatchObject({ restoreTo: B, expectedCurrentHash: C, otherSessions: [] });
      expect(planRestore(journal, { sessionId: "s2", userEntryId: "u1" }).steps).toEqual([]);
    });

    it("with workspace scope undoes everything after the target", () => {
      const plan = planRestore(journal, { sessionId: "s1", userEntryId: "u1" }, { scope: "workspace" });
      expect(plan.steps).toEqual([
        { path: "/ws/mine.ts", restoreTo: E, expectedCurrentHash: F, undoes: [3], otherSessions: [] },
        { path: "/ws/theirs.ts", restoreTo: null, expectedCurrentHash: D, undoes: [2], otherSessions: [] },
        { path: "/ws/shared.ts", restoreTo: A, expectedCurrentHash: C, undoes: [1, 0], otherSessions: [] },
      ]);
    });

    it("a later change by another session does not hide this session's earlier one", () => {
      const later = [...journal, change(4, "/ws/mine.ts", F, A, { sessionId: "s2", userEntryId: "x2" })];
      const step = planRestore(later, { sessionId: "s1", userEntryId: "u1" }).steps.find(
        (s) => s.path === "/ws/mine.ts",
      );
      expect(step).toEqual({
        path: "/ws/mine.ts",
        restoreTo: E,
        expectedCurrentHash: A,
        undoes: [3],
        otherSessions: ["s2"],
      });
    });
  });

  describe("rewinding a rewind (redo)", () => {
    const original = [
      change(0, "/ws/a.ts", A, B, { userEntryId: "u1" }),
      change(1, "/ws/new.ts", null, C, { kind: "write", userEntryId: "u1" }),
    ];
    const rewind = planRestore(original, { sessionId: "s1", userEntryId: "u1" });
    const restoreRecords = buildRestoreRecords(rewind, {
      startSeq: nextSeq(original),
      ts: 5000,
      sessionId: "s1",
      restoreId: "r1",
      current: new Map([
        ["/ws/a.ts", B],
        ["/ws/new.ts", C],
      ]),
    });
    const afterRewind = [...original, ...restoreRecords];

    it("journals the rewind with what it overwrote", () => {
      expect(restoreRecords).toEqual([
        {
          seq: 2,
          ts: 5000,
          sessionId: "s1",
          toolCallId: "restore:r1",
          kind: "restore",
          path: "/ws/new.ts",
          pre: C,
          postHash: null,
        },
        {
          seq: 3,
          ts: 5000,
          sessionId: "s1",
          toolCallId: "restore:r1",
          kind: "restore",
          path: "/ws/a.ts",
          pre: B,
          postHash: A,
        },
      ]);
      expect(restoreToolCallId("r1")).toBe("restore:r1");
    });

    it("can undo the rewind", () => {
      const redo = planRestore(afterRewind, { sessionId: "s1", fromSeq: 2 });
      expect(redo.steps).toEqual([
        { path: "/ws/a.ts", restoreTo: B, expectedCurrentHash: A, undoes: [3], otherSessions: [] },
        { path: "/ws/new.ts", restoreTo: C, expectedCurrentHash: null, undoes: [2], otherSessions: [] },
      ]);
    });

    it("rewinding to the original point again is a no-op", () => {
      expect(planRestore(afterRewind, { sessionId: "s1", userEntryId: "u1" })).toEqual({
        fromSeq: null,
        steps: [],
        untracked: [],
      });
    });

    it("new edits after a rewind are undone back through it", () => {
      const journal = [...afterRewind, change(4, "/ws/a.ts", A, D, { userEntryId: "u3" })];
      expect(planRestore(journal, { sessionId: "s1", userEntryId: "u1" }).steps).toEqual([
        { path: "/ws/a.ts", restoreTo: A, expectedCurrentHash: D, undoes: [4, 3, 0], otherSessions: [] },
      ]);
      expect(planRestore(journal, { sessionId: "s1", userEntryId: "u3" }).steps).toEqual([
        { path: "/ws/a.ts", restoreTo: A, expectedCurrentHash: D, undoes: [4], otherSessions: [] },
      ]);
    });

    it("records what was really on disk when it differs from the journal's expectation", () => {
      const records = buildRestoreRecords(rewind, {
        startSeq: 2,
        ts: 1,
        sessionId: "s1",
        restoreId: "r2",
        userEntryId: "u9",
        current: new Map<string, BlobHash | null>([
          ["/ws/a.ts", D], // edited by hand since
          ["/ws/new.ts", null], // already deleted by hand: nothing to do
        ]),
      });
      expect(records).toEqual([
        {
          seq: 2,
          ts: 1,
          sessionId: "s1",
          toolCallId: "restore:r2",
          kind: "restore",
          path: "/ws/a.ts",
          pre: D,
          postHash: A,
          userEntryId: "u9",
        },
      ]);
    });
  });

  it("omits files that are already back at the target content", () => {
    const journal = [change(0, "/ws/a.ts", A, B), change(1, "/ws/a.ts", B, A), change(2, "/ws/b.ts", C, D)];
    expect(planRestore(journal, { sessionId: "s1", fromSeq: 0 }).steps.map((s) => s.path)).toEqual(["/ws/b.ts"]);
    expect(planRestore(journal.slice(0, 2), { sessionId: "s1", fromSeq: 0 })).toEqual({
      fromSeq: null,
      steps: [],
      untracked: [],
    });
  });

  it("resolves the starting point from a sequence number, a user entry, or a timestamp", () => {
    const journal = [
      change(0, "/ws/a.ts", A, B, { userEntryId: "u1", ts: 100 }),
      change(1, "/ws/a.ts", B, C, { userEntryId: "u3", ts: 300 }),
      change(2, "/ws/z.ts", A, B, { sessionId: "s2", userEntryId: "u2", ts: 150 }),
    ];
    expect(resolveRestoreStart(journal, { sessionId: "s1", fromSeq: 7 })).toBe(7);
    expect(resolveRestoreStart(journal, { sessionId: "s1", userEntryId: "u3" })).toBe(1);
    // "u2" is a user message of s1 whose own turn changed nothing: fall back to its timestamp.
    expect(resolveRestoreStart(journal, { sessionId: "s1", userEntryId: "u2", fromTs: 200 })).toBe(1);
    expect(resolveRestoreStart(journal, { sessionId: "s1", fromTs: 50 })).toBe(0);
    expect(resolveRestoreStart(journal, { sessionId: "s1", userEntryId: "nope" })).toBeUndefined();
    expect(resolveRestoreStart(journal, { sessionId: "s1", fromTs: 999 })).toBeUndefined();
    expect(planRestore(journal, { sessionId: "s1", fromTs: 999 })).toEqual({ fromSeq: null, steps: [], untracked: [] });
    expect(planRestore([], { sessionId: "s1", fromSeq: 0 })).toEqual({ fromSeq: null, steps: [], untracked: [] });
  });

  it("reports untracked changes in range", () => {
    const bash = untracked(1, { userEntryId: "u1" });
    const foreign = untracked(2, { sessionId: "s2", userEntryId: "x1" });
    const journal: JournalRecord[] = [change(0, "/ws/a.ts", A, B, { userEntryId: "u1" }), bash, foreign];
    expect(planRestore(journal, { sessionId: "s1", userEntryId: "u1" }).untracked).toEqual([bash]);
    expect(planRestore(journal, { sessionId: "s1", userEntryId: "u1" }, { scope: "workspace" }).untracked).toEqual([
      bash,
      foreign,
    ]);
    // A turn that only ran a shell command still produces a plan the UI can warn about.
    const onlyBash = planRestore([untracked(0, { userEntryId: "u1" })], { sessionId: "s1", userEntryId: "u1" });
    expect(onlyBash).toMatchObject({ fromSeq: 0, steps: [] });
    expect(onlyBash.untracked).toHaveLength(1);
  });
});

describe("turn queries", () => {
  const journal: JournalRecord[] = [
    change(2, "/ws/b.ts", A, B, { userEntryId: "u1" }),
    change(0, "/ws/a.ts", A, B, { userEntryId: "u1" }),
    untracked(1, { userEntryId: "u2" }),
    untracked(3, { userEntryId: "u1", sessionId: "s2" }),
    untracked(4, { userEntryId: "u3", cause: "tooLarge", tool: "write", path: "/ws/big.bin" }),
  ];

  it("lists a turn's records in physical order", () => {
    expect(recordsForTurn(journal, "s1", "u1").map((r) => r.seq)).toEqual([0, 2]);
    expect(recordsForTurn(journal, "s1", "u9")).toEqual([]);
  });

  it("knows which turns changed files without a snapshot", () => {
    expect(turnHasUntrackedChanges(journal, "s1", "u1")).toBe(false);
    expect(turnHasUntrackedChanges(journal, "s1", "u2")).toBe(true);
    expect(turnHasUntrackedChanges(journal, "s1", "u3")).toBe(true);
    expect(turnHasUntrackedChanges(journal, "s2", "u1")).toBe(true);
  });

  it("hands out the next sequence number", () => {
    expect(nextSeq([])).toBe(0);
    expect(nextSeq(journal)).toBe(5);
  });
});

describe("detectConflicts", () => {
  const plan = planRestore(
    [change(0, "/ws/a.ts", A, B), change(1, "/ws/new.ts", null, C, { kind: "write" }), change(2, "/ws/c.ts", D, E)],
    { sessionId: "s1", fromSeq: 0 },
  );

  it("is silent when the working tree is what the journal expects", () => {
    const current = new Map<string, BlobHash | null>([
      ["/ws/a.ts", B],
      ["/ws/new.ts", C],
      ["/ws/c.ts", E],
    ]);
    expect(detectConflicts(plan, current)).toEqual([]);
  });

  it("classifies outside changes", () => {
    const current = new Map<string, BlobHash | null>([
      ["/ws/a.ts", F], // edited outside
      ["/ws/new.ts", null], // already gone, which is the target: fine
    ]);
    expect(detectConflicts(plan, current)).toEqual([
      { path: "/ws/c.ts", expected: E, actual: undefined, kind: "unknown" },
      { path: "/ws/a.ts", expected: B, actual: F, kind: "modified" },
    ]);
    expect(
      detectConflicts(
        plan,
        new Map([
          ["/ws/a.ts", null],
          ["/ws/new.ts", C],
          ["/ws/c.ts", E],
        ]),
      ),
    ).toEqual([{ path: "/ws/a.ts", expected: B, actual: null, kind: "missing" }]);
  });

  it("flags a file that exists where the journal expects none", () => {
    const journal = [change(0, "/ws/a.ts", A, null, { kind: "restore" })];
    const redo = planRestore(journal, { sessionId: "s1", fromSeq: 0 });
    expect(redo.steps).toEqual([
      { path: "/ws/a.ts", restoreTo: A, expectedCurrentHash: null, undoes: [0], otherSessions: [] },
    ]);
    expect(detectConflicts(redo, new Map([["/ws/a.ts", B]]))).toEqual([
      { path: "/ws/a.ts", expected: null, actual: B, kind: "unexpected" },
    ]);
    expect(detectConflicts(redo, new Map([["/ws/a.ts", A]]))).toEqual([]);
  });
});

describe("journal file format", () => {
  it("round-trips records, one per line", () => {
    const records: JournalRecord[] = [
      change(0, "/ws/a.ts", null, A, { kind: "write", userEntryId: "u1" }),
      untracked(1, { cause: "binary", tool: "write", path: "/ws/x.png" }),
    ];
    const text = records.map(serializeJournalRecord).join("");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n")).toHaveLength(3);
    expect(parseJournal(text)).toEqual({ records, skipped: 0 });
  });

  it("skips damaged lines and sorts by sequence", () => {
    const good1 = serializeJournalRecord(change(1, "/ws/a.ts", A, B));
    const good0 = serializeJournalRecord(change(0, "/ws/a.ts", null, A));
    const text = `${good1}not json\n{"seq":"x"}\n\n${good0}{"seq":2,"ts":1,"sessionId":"s1","toolCallId":"c","kind":"edit","path":"/ws/a.ts","pre":"`;
    const parsed = parseJournal(text);
    expect(parsed.records.map((r) => r.seq)).toEqual([0, 1]);
    expect(parsed.skipped).toBe(3);
    expect(parseJournal("")).toEqual({ records: [], skipped: 0 });
  });

  it("validates record shapes", () => {
    expect(isJournalRecord(change(0, "/ws/a.ts", A, B))).toBe(true);
    expect(isJournalRecord(untracked(0))).toBe(true);
    expect(isJournalRecord({ ...change(0, "/ws/a.ts", A, B), pre: "short" })).toBe(false);
    expect(isJournalRecord({ ...change(0, "/ws/a.ts", A, B), path: "" })).toBe(false);
    expect(isJournalRecord({ ...change(0, "/ws/a.ts", A, B), seq: -1 })).toBe(false);
    expect(isJournalRecord({ ...change(0, "/ws/a.ts", A, B), kind: "delete" })).toBe(false);
    expect(isJournalRecord({ ...untracked(0), cause: "magic" })).toBe(false);
    expect(isJournalRecord(null)).toBe(false);
    expect(isJournalRecord("x")).toBe(false);
  });

  it("names blobs by hash", () => {
    expect(isBlobHash(A)).toBe(true);
    expect(isBlobHash(A.toUpperCase())).toBe(false);
    expect(isBlobHash("abc")).toBe(false);
    expect(isBlobHash(null)).toBe(false);
    expect(blobRelativePath(A)).toBe(`blobs/aa/${A}.gz`);
  });

  it("has the documented default limits", () => {
    expect(CHECKPOINT_LIMITS).toEqual({
      maxFileBytes: 5 * 1024 * 1024,
      maxTotalBytes: 200 * 1024 * 1024,
      maxAgeDays: 30,
    });
  });
});

describe("planGc", () => {
  const now = 100 * DAY;
  const old = change(0, "/ws/a.ts", A, B, { ts: now - 31 * DAY });
  const recent = change(1, "/ws/a.ts", B, C, { ts: now - 29 * DAY });
  const orphan = change(2, "/ws/b.ts", D, E, { ts: now - DAY, sessionId: "gone" });
  const marker = untracked(3, { ts: now - DAY });
  const journal: JournalRecord[] = [recent, marker, old, orphan];

  it("drops records past the retention age", () => {
    const plan = planGc(journal, { now });
    expect(plan.drop).toEqual([old]);
    expect(plan.keep).toEqual([recent, orphan, marker]);
    expect([...plan.liveBlobs].sort()).toEqual([B, D]);
    expect(planGc(journal, { now, maxAgeDays: 1000 }).drop).toEqual([]);
  });

  it("drops records of sessions that no longer exist", () => {
    const plan = planGc(journal, { now, liveSessionIds: new Set(["s1"]) });
    expect(plan.drop).toEqual([old, orphan]);
    expect([...plan.liveBlobs]).toEqual([B]);
  });

  it("drops the oldest records until the blobs fit the size cap", () => {
    const sizes = new Map([
      [B, 60],
      [D, 60],
    ]);
    const plan = planGc(journal, { now, blobSizes: sizes, maxTotalBytes: 100 });
    expect(plan.drop).toEqual([old, recent]);
    expect([...plan.liveBlobs]).toEqual([D]);
    expect(planGc(journal, { now, blobSizes: sizes, maxTotalBytes: 120 }).drop).toEqual([old]);
  });

  it("counts a blob shared by several records once", () => {
    const shared = [change(0, "/ws/a.ts", A, B, { ts: now }), change(1, "/ws/b.ts", A, C, { ts: now })];
    expect([...referencedBlobs(shared)]).toEqual([A]);
    expect(planGc(shared, { now, blobSizes: new Map([[A, 80]]), maxTotalBytes: 100 }).drop).toEqual([]);
  });
});
