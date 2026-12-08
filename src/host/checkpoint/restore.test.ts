import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHECKPOINT_LIMITS, type JournalRecord, type RestoreConflict } from "@shared/checkpoint";
import { HASH_ABSENT } from "@shared/protocol/bridge";
import type { PiEvent } from "@shared/protocol/pi-rpc";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger, RewindConflictChoice, RewindScopeChoice } from "../ports";
import { type FileOps, journalPath, nodeFileOps, sha256 } from "./files";
import { CheckpointRecorder } from "./recorder";
import { checkpointAt, findChange, type OtherSessionChanges, planAt, restoreFiles, startSeqAt } from "./restore";
import { DiskCheckpointStore } from "./store";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

let root: string;
let work: string;
let store: DiskCheckpointStore;
let clock: number;
let recorder: CheckpointRecorder;
let ids: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-cp-restore-"));
  work = path.join(root, "work");
  fs.mkdirSync(work);
  store = new DiskCheckpointStore({ dir: path.join(root, "store"), logger: quiet });
  clock = 1_000;
  ids = 0;
  recorder = new CheckpointRecorder({
    store,
    fs: nodeFileOps,
    logger: quiet,
    now: () => clock,
    sessionId: () => "s1",
    enabled: () => true,
  });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const file = (name: string) => path.join(work, name);
const read = (name: string) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name)) : null);
const end = (id: string, name: string) =>
  ({
    type: "tool_execution_end",
    toolCallId: id,
    toolName: name,
    result: { content: [] },
    isError: false,
  }) as unknown as PiEvent;

/** What the agent does through the gate: snapshot, write, record. */
async function agentWrites(id: string, name: string, content: string | Buffer): Promise<void> {
  clock += 10;
  const abs = file(name);
  const before = fs.existsSync(abs) ? fs.readFileSync(abs) : null;
  await recorder.beforeAllow({
    toolCallId: id,
    tool: before === null ? "write" : "edit",
    input: {},
    preview: {
      kind: "file",
      path: abs,
      beforeHash: before === null ? HASH_ABSENT : sha256(before),
      before: before === null ? null : before.toString("utf8"),
      after: content.toString(),
    },
  });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  recorder.onEvent(end(id, before === null ? "write" : "edit"));
  await recorder.flushed();
}

function restore(fromTs: number, choice: RewindConflictChoice = "skip") {
  const asked: RestoreConflict[][] = [];
  const result = restoreFiles(
    { store, fs: nodeFileOps, logger: quiet, now: () => (clock += 10), newId: () => `r${++ids}` },
    {
      sessionId: "s1",
      fromTs,
      decide: async (conflicts) => {
        asked.push(conflicts);
        return choice;
      },
    },
  );
  return { result, asked };
}

describe("restoreFiles", () => {
  it("puts two turns of edits back to the state before turn 1, byte for byte, and can undo that", async () => {
    const crlf = Buffer.from("﻿line one\r\nline two\r\n", "utf8");
    fs.writeFileSync(file("a.txt"), crlf);
    const turn1 = clock + 1;
    await agentWrites("t1", "a.txt", "changed in turn 1\n");
    await agentWrites("t2", "src/new.ts", "export const x = 1;\n");
    const turn2 = clock + 1;
    await agentWrites("t3", "a.txt", "changed in turn 2\n");

    // The checkpoint of each user message counts the files a rewind would restore.
    const records = await store.records();
    expect(checkpointAt(records, turn1)).toEqual({ id: `cp${startSeqAt(records, turn1)}`, files: 2 });
    expect(checkpointAt(records, turn2)).toMatchObject({ files: 1 });
    expect(checkpointAt(records, clock + 1)).toBeUndefined();

    const { result, asked } = restore(turn1);
    const outcome = await result;
    expect(asked).toEqual([]);
    expect(outcome).toMatchObject({ cancelled: false, conflicts: [], failed: [] });
    expect(outcome.restored.sort()).toEqual([journalPath(file("a.txt")), journalPath(file("src/new.ts"))].sort());
    expect(read("a.txt")?.equals(crlf)).toBe(true);
    expect(read("src/new.ts")).toBeNull();
    // The folder the agent's write created is gone too.
    expect(fs.existsSync(file("src"))).toBe(false);

    // The rewind is journaled: rewinding to it again changes nothing, and undoing it restores turn 2's state.
    const after = await store.records();
    const restores = after.filter((r) => r.kind === "restore");
    expect(restores).toHaveLength(2);
    expect(planAt(after, "s1", turn1).steps).toEqual([]);
    const first = restores[0] as JournalRecord;
    const redo = await restore(first.ts).result;
    expect(redo.restored).toHaveLength(2);
    expect(read("a.txt")?.toString()).toBe("changed in turn 2\n");
    expect(read("src/new.ts")?.toString()).toBe("export const x = 1;\n");
  });

  it("asks about files changed outside the agent: skip leaves them, overwrite restores, cancel does nothing", async () => {
    fs.writeFileSync(file("a.txt"), "original a\n");
    fs.writeFileSync(file("b.txt"), "original b\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "agent a\n");
    await agentWrites("t2", "b.txt", "agent b\n");
    fs.writeFileSync(file("b.txt"), "the user edited b\n");

    const cancel = restore(turn, "cancel");
    expect(await cancel.result).toMatchObject({ cancelled: true, restored: [] });
    expect(cancel.asked[0]).toEqual([
      {
        path: journalPath(file("b.txt")),
        expected: sha256(Buffer.from("agent b\n")),
        actual: sha256(Buffer.from("the user edited b\n")),
        kind: "modified",
      },
    ]);
    expect(read("a.txt")?.toString()).toBe("agent a\n");

    const skip = await restore(turn, "skip").result;
    expect(skip.conflicts).toEqual([journalPath(file("b.txt"))]);
    expect(skip.restored).toEqual([journalPath(file("a.txt"))]);
    expect(read("a.txt")?.toString()).toBe("original a\n");
    expect(read("b.txt")?.toString()).toBe("the user edited b\n");

    const overwrite = await restore(turn, "overwrite").result;
    expect(overwrite.restored).toEqual([journalPath(file("b.txt"))]);
    expect(read("b.txt")?.toString()).toBe("original b\n");
    // The user's version was saved before it was overwritten.
    expect(await store.readBlob(sha256(Buffer.from("the user edited b\n")))).toBeDefined();
  });

  it("treats a deleted file as a conflict, and a file already back at the checkpoint as none", async () => {
    fs.writeFileSync(file("a.txt"), "v1\n");
    fs.writeFileSync(file("b.txt"), "w1\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "v2\n");
    await agentWrites("t2", "b.txt", "w2\n");
    fs.rmSync(file("a.txt"));
    fs.writeFileSync(file("b.txt"), "w1\n");
    const { result, asked } = restore(turn, "skip");
    const outcome = await result;
    expect(asked[0]?.map((c) => c.kind)).toEqual(["missing"]);
    expect(outcome.conflicts).toEqual([journalPath(file("a.txt"))]);
    expect(outcome.restored).toEqual([]);
  });

  it("reports shell markers in range and a missing blob as a failure", async () => {
    fs.writeFileSync(file("a.txt"), "v1\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "v2\n");
    clock += 10;
    recorder.noteShell("bash");
    await recorder.flushed();
    const records = await store.records();
    expect(checkpointAt(records, turn)).toMatchObject({ files: 1, incomplete: true });
    fs.rmSync(path.join(root, "store", "blobs"), { recursive: true });
    const outcome = await restore(turn).result;
    expect(outcome.untracked).toBe(1);
    expect(outcome.failed).toEqual([{ path: journalPath(file("a.txt")), error: "the saved content is missing" }]);
    expect(read("a.txt")?.toString()).toBe("v2\n");
  });

  it("never overwrites or deletes a file whose current content cannot be saved first (binary, too large)", async () => {
    fs.writeFileSync(file("data.txt"), "text\n");
    const turn = clock + 1;
    await agentWrites("t1", "data.txt", "agent text\n");
    await agentWrites("t2", "big.txt", "small at first\n");
    await agentWrites("t3", "fine.txt", "fine\n");
    // Afterwards the files became binary / larger than the checkpoint limit (a build, the user, a shell command).
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
    const huge = Buffer.alloc(CHECKPOINT_LIMITS.maxFileBytes + 1, 0x61);
    fs.writeFileSync(file("data.txt"), binary);
    fs.writeFileSync(file("big.txt"), huge);

    const { result, asked } = restore(turn, "overwrite");
    const outcome = await result;
    // Not even asked about: overwriting them could not be undone.
    expect(asked).toEqual([]);
    expect(outcome.unsafe.sort()).toEqual([journalPath(file("big.txt")), journalPath(file("data.txt"))].sort());
    expect(outcome.restored).toEqual([journalPath(file("fine.txt"))]);
    expect(read("data.txt")?.equals(binary)).toBe(true);
    expect(read("big.txt")?.equals(huge)).toBe(true);
    expect(read("fine.txt")).toBeNull();
  });

  it("leaves a file alone that changed while the conflict question was open, and keeps what it overwrites", async () => {
    fs.writeFileSync(file("a.txt"), "A0\n");
    fs.writeFileSync(file("b.txt"), "B0\n");
    fs.writeFileSync(file("c.txt"), "C0\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "A1\n");
    await agentWrites("t2", "b.txt", "B1\n");
    await agentWrites("t3", "c.txt", "C1\n");
    fs.writeFileSync(file("a.txt"), "A by the user\n"); // the conflict the user is asked about
    const outcome = await restoreFiles(
      { store, fs: nodeFileOps, logger: quiet, now: () => (clock += 10), newId: () => `r${++ids}` },
      {
        sessionId: "s1",
        fromTs: turn,
        decide: async () => {
          // While the question is open, something else changes b (another chat, a formatter, git).
          fs.writeFileSync(file("b.txt"), "B changed meanwhile\n");
          return "overwrite";
        },
      },
    );
    expect(read("b.txt")?.toString()).toBe("B changed meanwhile\n");
    expect(outcome.conflicts).toEqual([journalPath(file("b.txt"))]);
    expect(outcome.restored.sort()).toEqual([journalPath(file("a.txt")), journalPath(file("c.txt"))].sort());
    expect(read("a.txt")?.toString()).toBe("A0\n");
    // What the rewind overwrote is kept, so the rewind can be undone.
    expect(await store.readBlob(sha256(Buffer.from("A by the user\n")))).toBeDefined();
    const restores = (await store.records()).filter((r) => r.kind === "restore");
    expect(restores.map((r) => (r.kind === "restore" ? r.path : ""))).not.toContain(journalPath(file("b.txt")));
  });

  it("journals the rewind before writing any file, and corrects the journal for a file it could not write", async () => {
    fs.writeFileSync(file("a.txt"), "A0\n");
    fs.writeFileSync(file("b.txt"), "B0\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "A1\n");
    await agentWrites("t2", "b.txt", "B1\n");
    const journaledAtFirstWrite: string[] = [];
    const failing: FileOps = {
      ...nodeFileOps,
      async write(abs, data) {
        if (journaledAtFirstWrite.length === 0) {
          for (const r of await store.records()) if (r.kind === "restore") journaledAtFirstWrite.push(r.path);
        }
        if (abs === journalPath(file("b.txt"))) throw new Error("disk full");
        await nodeFileOps.write(abs, data);
      },
    };
    const outcome = await restoreFiles(
      { store, fs: failing, logger: quiet, now: () => (clock += 10), newId: () => `r${++ids}` },
      { sessionId: "s1", fromTs: turn, decide: async () => "overwrite" },
    );
    // A crash in the middle would still leave both files described, with their current content saved.
    expect(journaledAtFirstWrite.sort()).toEqual([journalPath(file("a.txt")), journalPath(file("b.txt"))].sort());
    expect(outcome.restored).toEqual([journalPath(file("a.txt"))]);
    expect(outcome.failed).toEqual([{ path: journalPath(file("b.txt")), error: "disk full" }]);
    expect(read("a.txt")?.toString()).toBe("A0\n");
    expect(read("b.txt")?.toString()).toBe("B1\n");
    // The journal ends up telling the truth: b still holds B1, so undoing the rewind only touches a.
    const after = await store.records();
    const rewound = after.filter((r) => r.kind === "restore");
    const undo = planAt(after, "s1", rewound[0]?.ts ?? 0);
    expect(undo.steps.map((step) => step.path)).toEqual([journalPath(file("a.txt"))]);
    expect(planAt(after, "s1", turn).steps.map((step) => step.path)).toEqual([journalPath(file("b.txt"))]);
  });

  it("writes files whole: permissions kept, no temporary file left, read-only files and links refused", async () => {
    const target = file("script.sh");
    fs.writeFileSync(target, "#!/bin/sh\necho one\n");
    fs.chmodSync(target, 0o751);
    await nodeFileOps.write(target, Buffer.from("#!/bin/sh\necho two\n"));
    expect(read("script.sh")?.toString()).toBe("#!/bin/sh\necho two\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(target).mode & 0o777).toBe(0o751);
      fs.chmodSync(target, 0o444);
      await expect(nodeFileOps.write(target, Buffer.from("x"))).rejects.toThrow();
      expect(read("script.sh")?.toString()).toBe("#!/bin/sh\necho two\n");
      fs.symlinkSync(target, file("link.sh"));
      await expect(nodeFileOps.write(file("link.sh"), Buffer.from("x"))).rejects.toThrow(/symbolic link/);
    }
    expect(fs.readdirSync(work).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
    "treats two spellings of one file as one file where case does not matter",
    async () => {
      fs.writeFileSync(file("Notes.md"), "v0\n");
      const turn = clock + 1;
      await agentWrites("t1", "Notes.md", "v1\n");
      await agentWrites("t2", "notes.md", "v2\n");
      const { result, asked } = restore(turn);
      const outcome = await result;
      expect(asked).toEqual([]);
      expect(outcome.restored).toHaveLength(1);
      expect(read("Notes.md")?.toString()).toBe("v0\n");
    },
  );

  it("removes only the empty folders the agent's writes created", async () => {
    fs.mkdirSync(file("existing"));
    const turn = clock + 1;
    await agentWrites("t1", "existing/a.ts", "a\n"); // the folder was there before
    await agentWrites("t2", "made/deep/b.ts", "b\n"); // `made` and `made/deep` are new
    await agentWrites("t3", "kept/c.ts", "c\n"); // new, but the user adds a file to it
    await agentWrites("t4", "made/d.ts", "d\n"); // `made` exists by now
    fs.writeFileSync(file("kept/user.txt"), "mine\n");

    const outcome = await restore(turn).result;
    expect(outcome.restored).toHaveLength(4);
    expect(fs.existsSync(file("existing"))).toBe(true);
    expect(fs.existsSync(file("made"))).toBe(false);
    expect(read("kept/user.txt")?.toString()).toBe("mine\n");
    expect(read("kept/c.ts")).toBeNull();
  });
});

describe("restoreFiles across chats", () => {
  /** The same folder, a second chat. */
  const other = () =>
    new CheckpointRecorder({
      store,
      fs: nodeFileOps,
      logger: quiet,
      now: () => clock,
      sessionId: () => "s2",
      enabled: () => true,
    });

  async function writesAs(rec: CheckpointRecorder, id: string, name: string, content: string): Promise<void> {
    const saved = recorder;
    recorder = rec;
    try {
      await agentWrites(id, name, content);
    } finally {
      recorder = saved;
    }
  }

  function restoreWith(fromTs: number, scope?: RewindScopeChoice) {
    const asked: OtherSessionChanges[] = [];
    const result = restoreFiles(
      { store, fs: nodeFileOps, logger: quiet, now: () => (clock += 10), newId: () => `r${++ids}` },
      {
        sessionId: "s1",
        fromTs,
        decide: async () => "overwrite",
        ...(scope
          ? {
              decideScope: async (others: OtherSessionChanges) => {
                asked.push(others);
                return scope;
              },
            }
          : {}),
      },
    );
    return { result, asked };
  }

  async function scenario(): Promise<number> {
    fs.writeFileSync(file("a.txt"), "original a\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "s1 a\n");
    const s2 = other();
    await writesAs(s2, "u1", "b.txt", "s2 b\n");
    await writesAs(s2, "u2", "a.txt", "s2 a\n");
    return turn;
  }

  it("asks before undoing another chat's changes, naming its files and session; cancel changes nothing", async () => {
    const turn = await scenario();
    const { result, asked } = restoreWith(turn, "cancel");
    expect(await result).toMatchObject({ cancelled: true, restored: [] });
    expect(asked).toEqual([
      { files: [journalPath(file("a.txt")), journalPath(file("b.txt"))].sort(), sessionIds: ["s2"] },
    ]);
    expect(read("a.txt")?.toString()).toBe("s2 a\n");
    expect(read("b.txt")?.toString()).toBe("s2 b\n");
  });

  it("restores every chat's changes on 'all'", async () => {
    const turn = await scenario();
    const outcome = await restoreWith(turn, "all").result;
    expect(outcome.restored).toHaveLength(2);
    expect(read("a.txt")?.toString()).toBe("original a\n");
    expect(read("b.txt")).toBeNull();
  });

  it("restores only this chat's changes on 'thisChat', and without anyone to ask", async () => {
    for (const scope of ["thisChat", undefined] as const) {
      fs.rmSync(path.join(root, "store"), { recursive: true, force: true });
      fs.rmSync(file("b.txt"), { force: true });
      store = new DiskCheckpointStore({ dir: path.join(root, "store"), logger: quiet });
      recorder = new CheckpointRecorder({
        store,
        fs: nodeFileOps,
        logger: quiet,
        now: () => clock,
        sessionId: () => "s1",
        enabled: () => true,
      });
      const turn = await scenario();
      const outcome = await restoreWith(turn, scope).result;
      // a.txt was changed by this chat too: it goes back to before this chat's change.
      expect(outcome.restored).toEqual([journalPath(file("a.txt"))]);
      expect(read("a.txt")?.toString()).toBe("original a\n");
      expect(read("b.txt")?.toString()).toBe("s2 b\n");
    }
  });

  it("does not ask when only this chat changed files since the point", async () => {
    fs.writeFileSync(file("a.txt"), "v1\n");
    await writesAs(other(), "u0", "c.txt", "before the point\n");
    const turn = clock + 1;
    await agentWrites("t1", "a.txt", "v2\n");
    const { result, asked } = restoreWith(turn, "cancel");
    expect((await result).restored).toEqual([journalPath(file("a.txt"))]);
    expect(asked).toEqual([]);
    expect(read("c.txt")?.toString()).toBe("before the point\n");
  });
});

describe("findChange", () => {
  it("prefers the record of the same session nearest in time when ids repeat", () => {
    const base = { kind: "edit", path: "/a", pre: null, postHash: null } as const;
    const records: JournalRecord[] = [
      { ...base, seq: 0, ts: 100, sessionId: "s1", toolCallId: "call_0" },
      { ...base, seq: 1, ts: 5_000, sessionId: "s1", toolCallId: "call_0" },
      { ...base, seq: 2, ts: 5_001, sessionId: "s2", toolCallId: "call_0" },
    ];
    expect(findChange(records, "call_0", "s1", 4_900)?.seq).toBe(1);
    expect(findChange(records, "call_0", "s1", 150)?.seq).toBe(0);
    expect(findChange(records, "call_0", "s2", undefined)?.seq).toBe(2);
    expect(findChange(records, "nope", "s1", 0)).toBeUndefined();
  });
});

describe("a folder replaced by a link after the change (security audit B-8)", () => {
  it("is not written through, whichever answer the user gives; the outside file stays as it was", async () => {
    const outside = path.join(root, "outside-dot-ssh");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "authorized_keys"), "ssh-ed25519 USER-KEY\n");
    fs.mkdirSync(file("cfg"));
    fs.writeFileSync(file("cfg/authorized_keys"), "ssh-ed25519 ATTACKER-KEY\n");
    const before = clock + 1;
    await agentWrites("t1", "cfg/authorized_keys", "edited by the agent\n");
    // `git pull` (or anything else) replaces the folder by a link out of the workspace.
    fs.rmSync(file("cfg"), { recursive: true });
    fs.symlinkSync(outside, file("cfg"));
    for (const choice of ["overwrite", "skip"] as const) {
      const outcome = await restore(before, choice).result;
      expect(outcome.restored).toEqual([]);
      expect(fs.readFileSync(path.join(outside, "authorized_keys"), "utf8")).toBe("ssh-ed25519 USER-KEY\n");
    }
    const outcome = await restore(before, "overwrite").result;
    expect(outcome.failed[0]?.error ?? outcome.conflicts[0]).toBeDefined();
  });

  it("a file replaced by a link is never written through either", async () => {
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(outside, "outside\n");
    fs.writeFileSync(file("a.txt"), "one\n");
    const before = clock + 1;
    await agentWrites("t1", "a.txt", "two\n");
    fs.rmSync(file("a.txt"));
    fs.symlinkSync(outside, file("a.txt"));
    await restore(before, "overwrite").result;
    expect(fs.readFileSync(outside, "utf8")).toBe("outside\n");
  });

  it("control: an unchanged path is restored as before", async () => {
    fs.writeFileSync(file("b.txt"), "one\n");
    const before = clock + 1;
    await agentWrites("t1", "b.txt", "two\n");
    const outcome = await restore(before, "overwrite").result;
    expect(outcome.restored).toEqual([journalPath(file("b.txt"))]);
    expect(read("b.txt")?.toString()).toBe("one\n");
  });
});
