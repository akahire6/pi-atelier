import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryLogger } from "../webview/testing";
import { readAppended } from "./jsonlTail";
import { SessionIndex } from "./sessionIndex";
import {
  expandPath,
  resolveSessionLocation,
  SESSION_DIR_ENV,
  type SessionLocation,
  sameCwd,
  sessionDirFlag,
  sessionFolderName,
} from "./sessionLocation";
import {
  appendRecords,
  assistant,
  entry,
  header,
  removeDir,
  tempDir,
  touchLater,
  user,
  writeSession,
} from "./testFixtures";
import type { WatchFn } from "./watch";

let root: string;
let sessionsRoot: string;
const cleanups: (() => void)[] = [];

beforeEach(() => {
  root = tempDir();
  sessionsRoot = path.join(root, "agent", "sessions");
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  removeDir(root);
});

function makeIndex(
  cwds: string[],
  location: SessionLocation = { kind: "perCwd", root: sessionsRoot },
  watch?: WatchFn,
) {
  const index = new SessionIndex({
    location: async () => location,
    projectCwds: () => cwds,
    logger: memoryLogger(),
    watch: watch ?? (() => undefined),
    debounceMs: 5,
    retryWatchMs: 0,
  });
  cleanups.push(() => index.dispose());
  return index;
}

function changed(index: SessionIndex): Promise<void> {
  return new Promise((resolve) => {
    const off = index.onDidChange(() => {
      off();
      resolve();
    });
  });
}

describe("session location", () => {
  it("names the per-folder directory like Pi (lossy)", () => {
    // Pi resolves the folder first, so on Windows it gains the current drive: "--C--Users-me-project--".
    const drive = /^[A-Za-z]:/.test(path.resolve("/")) ? `${path.resolve("/").slice(0, 1)}--` : "";
    expect(sessionFolderName("/Users/me/project")).toBe(`--${drive}Users-me-project--`);
    expect(sessionFolderName("/a/b-c")).toBe(sessionFolderName("/a/b/c"));
  });

  it("prefers --session-dir, then the environment, then settings.json, then the default", async () => {
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const base = { agentDir, homeDir: "/home/me", baseDir: "/work" };
    expect(await resolveSessionLocation({ ...base, env: {} })).toEqual({
      kind: "perCwd",
      root: path.join(agentDir, "sessions"),
    });
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/pi-sessions" }));
    expect(await resolveSessionLocation({ ...base, env: {} })).toEqual({
      kind: "flat",
      dir: path.resolve("/home/me", "pi-sessions"),
    });
    expect(await resolveSessionLocation({ ...base, env: { [SESSION_DIR_ENV]: "/env/dir" } })).toEqual({
      kind: "flat",
      dir: path.resolve("/env/dir"),
    });
    expect(
      await resolveSessionLocation({
        ...base,
        env: { [SESSION_DIR_ENV]: "/env/dir" },
        extraArgs: ["--session-dir=rel"],
      }),
    ).toEqual({ kind: "flat", dir: path.resolve("/work", "rel") });
  });

  it("ignores a broken settings file", async () => {
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "settings.json"), "{ not json");
    expect((await resolveSessionLocation({ agentDir, env: {} })).kind).toBe("perCwd");
  });

  it("reads --session-dir in both spellings and stops at --", () => {
    expect(sessionDirFlag(["--session-dir", "/a"])).toBe("/a");
    expect(sessionDirFlag(["--session-dir=/b", "--model", "x"])).toBe("/b");
    expect(sessionDirFlag(["--", "--session-dir", "/c"])).toBeUndefined();
    expect(expandPath("~", "/h", "/w")).toBe(path.resolve("/h"));
  });

  it("compares working directories like Pi", () => {
    expect(sameCwd("/a/b/", "/a/b", "darwin")).toBe(true);
    expect(sameCwd("/a/B", "/a/b", "darwin")).toBe(false);
    expect(sameCwd("C:\\Work", "c:\\work", "win32")).toBe(true);
  });
});

describe("reading a session file", () => {
  it("reads headers, names, first messages, times, counts and parents", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const file = writeSession(dir, "2026-11-30T10-00-00-000Z_s1.jsonl", [
      header("s1", cwd, { parentSession: "/old/session.jsonl" }),
      entry("message", "sys", null, "2026-11-30T10:00:00.000Z", {
        message: { role: "system", content: "", timestamp: Date.parse("2026-11-30T10:00:00.000Z") },
      }),
      user("u1", "sys", "2026-11-30T10:01:00.000Z", "fix the token refresh"),
      assistant("a1", "u1", "2026-11-30T10:02:00.000Z", "done"),
      entry("session_info", "n1", "a1", "2026-11-30T10:03:00.000Z", { name: "  auth refactor " }),
      entry("label", "l1", "n1", "2026-11-30T10:04:00.000Z", { targetId: "u1", label: "start" }),
    ]);
    const index = makeIndex([cwd]);
    await index.refresh();
    expect(index.status).toBe("ready");
    expect(index.projectSessions()).toEqual([
      {
        file,
        id: "s1",
        cwd,
        version: 3,
        name: "auth refactor",
        firstMessage: "fix the token refresh",
        created: Date.parse("2026-11-30T10:00:00.000Z"),
        updated: Date.parse("2026-11-30T10:02:00.000Z"),
        messageCount: 3,
        parentSession: "/old/session.jsonl",
      },
    ]);
  });

  it("counts every branch and a compaction, and an empty session_info clears the name", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    writeSession(dir, "b.jsonl", [
      header("b", cwd),
      user("u1", null, "2026-11-30T10:01:00.000Z", "first"),
      assistant("a1", "u1", "2026-11-30T10:02:00.000Z", "one"),
      entry("session_info", "n1", "a1", "2026-11-30T10:02:30.000Z", { name: "named" }),
      // A second branch from u1.
      assistant("a2", "u1", "2026-11-30T10:05:00.000Z", "two"),
      entry("compaction", "c1", "a2", "2026-11-30T10:06:00.000Z", {
        summary: "summary",
        firstKeptEntryId: "a2",
        tokensBefore: 48_000,
      }),
      user("u2", "c1", "2026-11-30T10:07:00.000Z", "after compaction"),
      entry("session_info", "n2", "u2", "2026-11-30T10:08:00.000Z", { name: "" }),
    ]);
    const index = makeIndex([cwd]);
    await index.refresh();
    const [summary] = index.projectSessions();
    expect(summary?.messageCount).toBe(4);
    expect(summary?.name).toBeUndefined();
    expect(summary?.firstMessage).toBe("first");
    expect(summary?.updated).toBe(Date.parse("2026-11-30T10:07:00.000Z"));
  });

  it("ignores a truncated last line until it is complete", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const file = writeSession(dir, "t.jsonl", [header("t", cwd), user("u1", null, "2026-11-30T10:01:00.000Z", "hi")]);
    const partial = JSON.stringify(assistant("a1", "u1", "2026-11-30T10:02:00.000Z", "hello"));
    fs.appendFileSync(file, partial.slice(0, 40));
    const index = makeIndex([cwd]);
    await index.refresh();
    expect(index.projectSessions()[0]?.messageCount).toBe(1);

    fs.appendFileSync(file, `${partial.slice(40)}\n`);
    touchLater(file);
    await index.refresh();
    expect(index.projectSessions()[0]?.messageCount).toBe(2);
    expect(index.projectSessions()[0]?.updated).toBe(Date.parse("2026-11-30T10:02:00.000Z"));
  });

  it("skips files that are not sessions and lines that are not JSON", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    writeSession(dir, "not-a-session.jsonl", [{ type: "something" }]);
    const file = writeSession(dir, "ok.jsonl", [header("ok", cwd)]);
    fs.appendFileSync(file, "{ broken json\n");
    appendRecords(file, [user("u1", null, "2026-11-30T10:01:00.000Z", "still read")]);
    const index = makeIndex([cwd]);
    await index.refresh();
    expect(index.projectSessions().map((s) => [s.id, s.firstMessage])).toEqual([["ok", "still read"]]);
  });
});

describe("project and other sessions", () => {
  it("matches sessions by the header's cwd, not by the lossy folder name", async () => {
    const mine = "/a/b/c";
    const theirs = "/a/b-c";
    const shared = path.join(sessionsRoot, sessionFolderName(mine));
    expect(sessionFolderName(theirs)).toBe(path.basename(shared));
    writeSession(shared, "1.jsonl", [header("mine", mine), user("u", null, "2026-11-30T10:00:00.000Z", "m")]);
    writeSession(shared, "2.jsonl", [header("theirs", theirs), user("u", null, "2026-11-30T11:00:00.000Z", "t")]);
    writeSession(path.join(sessionsRoot, sessionFolderName("/elsewhere")), "3.jsonl", [
      header("elsewhere", "/elsewhere"),
      user("u", null, "2026-11-30T12:00:00.000Z", "e"),
    ]);
    const index = makeIndex([mine]);
    await index.refresh();
    expect(index.projectSessions().map((s) => s.id)).toEqual(["mine"]);
    expect(index.otherSessions()).toBeUndefined();

    await index.loadOthers();
    expect(index.othersReady).toBe(true);
    expect(index.otherSessions()?.map((s) => s.id)).toEqual(["elsewhere", "theirs"]);
  });

  it("reads a flat custom directory once and splits it by cwd", async () => {
    const flat = path.join(root, "flat");
    writeSession(flat, "1.jsonl", [header("p", "/proj"), user("u", null, "2026-11-30T10:00:00.000Z", "p")]);
    writeSession(flat, "2.jsonl", [header("o", "/other"), user("u", null, "2026-11-30T10:00:00.000Z", "o")]);
    const index = makeIndex(["/proj"], { kind: "flat", dir: flat });
    await index.refresh();
    expect(index.projectSessions().map((s) => s.id)).toEqual(["p"]);
    await index.loadOthers();
    expect(index.otherSessions()?.map((s) => s.id)).toEqual(["o"]);
  });

  it("treats a missing sessions folder as empty", async () => {
    const index = makeIndex(["/nothing/here"]);
    await index.refresh();
    expect(index.status).toBe("ready");
    expect(index.projectSessions()).toEqual([]);
    await index.loadOthers();
    expect(index.otherSessions()).toEqual([]);
  });
});

describe("sessions that exist (checkpoint collection) and their titles", () => {
  it("lists the ids in the project folder, read again from the disk, and titles them like the Sessions view", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const a = writeSession(dir, "a.jsonl", [
      header("a", cwd),
      user("u", null, "2026-11-30T10:00:00.000Z", "Fix\n the bug"),
    ]);
    writeSession(dir, "b.jsonl", [
      header("b", cwd),
      entry("session_info", "n", null, "2026-11-30T10:00:00.000Z", { name: "Named" }),
    ]);
    writeSession(dir, "junk.jsonl", [{ type: "something" }]);
    const index = makeIndex([cwd]);
    expect(index.status).toBe("idle");
    expect([...((await index.liveSessionIds(cwd)) ?? [])].sort()).toEqual(["a", "b"]);
    expect(index.titleOf("a")).toBe("Fix the bug");
    expect(index.titleOf("b")).toBe("Named");
    expect(index.titleOf("nope")).toBeUndefined();

    // A deleted session is gone at once, without waiting for a watch event.
    fs.rmSync(a);
    expect([...((await index.liveSessionIds(cwd)) ?? [])]).toEqual(["b"]);
  });

  it("cannot tell for other folders, a missing or empty folder, or a file it could not read", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const index = makeIndex([cwd]);
    expect(await index.liveSessionIds("/somewhere/else")).toBeUndefined();
    expect(await index.liveSessionIds(cwd)).toBeUndefined();
    fs.mkdirSync(dir, { recursive: true });
    expect(await index.liveSessionIds(cwd)).toBeUndefined();
    writeSession(dir, "a.jsonl", [header("a", cwd)]);
    // A file that is still empty (being created) has no header yet.
    fs.writeFileSync(path.join(dir, "new.jsonl"), "");
    expect(await index.liveSessionIds(cwd)).toBeUndefined();
  });

  it("loads once on demand", async () => {
    const cwd = "/work/app";
    writeSession(path.join(sessionsRoot, sessionFolderName(cwd)), "a.jsonl", [header("a", cwd)]);
    const index = makeIndex([cwd]);
    await index.loaded();
    expect(index.status).toBe("ready");
    expect(index.projectSessions().map((s) => s.id)).toEqual(["a"]);
  });
});

describe("incremental refresh", () => {
  it("reads only what was appended, and notices a rewritten file", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const file = writeSession(dir, "s.jsonl", [header("s", cwd), user("u1", null, "2026-11-30T10:01:00.000Z", "one")]);
    const index = makeIndex([cwd]);
    await index.refresh();

    // Unchanged: no event.
    let events = 0;
    index.onDidChange(() => events++);
    await index.refresh();
    expect(events).toBe(0);

    appendRecords(file, [entry("session_info", "n", "u1", "2026-11-30T10:02:00.000Z", { name: "named" })]);
    touchLater(file);
    await index.refresh();
    expect(index.projectSessions()[0]?.name).toBe("named");
    expect(events).toBe(1);

    // Same length, different bytes before the cursor: read again from the start.
    const text = fs.readFileSync(file, "utf8").replace('"one"', '"uno"');
    fs.writeFileSync(file, text);
    touchLater(file, 10);
    await index.refresh();
    expect(index.projectSessions()[0]?.firstMessage).toBe("uno");
    expect(index.projectSessions()[0]?.name).toBe("named");
  });

  it("forgets deleted files and picks up new ones", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const a = writeSession(dir, "a.jsonl", [header("a", cwd)]);
    const index = makeIndex([cwd]);
    await index.refresh();
    fs.rmSync(a);
    writeSession(dir, "b.jsonl", [header("b", cwd)]);
    await index.refresh();
    expect(index.projectSessions().map((s) => s.id)).toEqual(["b"]);
    await index.refreshFile(path.join(dir, "b.jsonl"));
    expect(index.find(path.join(dir, "b.jsonl"))?.id).toBe("b");
  });

  it("refreshes after a watch event (debounced) and watches the root and the project folder", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const triggers = new Map<string, () => void>();
    const watch: WatchFn = (target, onChange) => {
      triggers.set(target, onChange);
      return { closed: false, close: () => triggers.delete(target) };
    };
    const index = makeIndex([cwd], { kind: "perCwd", root: sessionsRoot }, watch);
    index.start();
    await changed(index);
    expect([...triggers.keys()].sort()).toEqual([sessionsRoot, dir].sort());

    writeSession(dir, "new.jsonl", [header("new", cwd), user("u", null, "2026-11-30T10:00:00.000Z", "hello")]);
    const next = changed(index);
    triggers.get(dir)?.();
    triggers.get(dir)?.();
    await next;
    expect(index.projectSessions().map((s) => s.firstMessage)).toEqual(["hello"]);
  });

  it("retries a folder that could not be watched on the next refresh", async () => {
    const cwd = "/work/app";
    const dir = path.join(sessionsRoot, sessionFolderName(cwd));
    const watched: string[] = [];
    const watch: WatchFn = (target) => {
      if (!fs.existsSync(target)) return undefined;
      watched.push(target);
      return { closed: false, close() {} };
    };
    const index = makeIndex([cwd], { kind: "perCwd", root: sessionsRoot }, watch);
    await index.refresh();
    expect(watched).toEqual([]);
    fs.mkdirSync(dir, { recursive: true });
    await index.refresh();
    expect(watched.sort()).toEqual([sessionsRoot, dir].sort());
  });
});

describe("readAppended", () => {
  it("does not consume a line without its LF and resumes after it", async () => {
    const file = path.join(root, "x.jsonl");
    fs.writeFileSync(file, '{"a":1}\n{"b":');
    const seen: unknown[] = [];
    const first = await readAppended(file, undefined, { onRecord: (value) => seen.push(value) });
    expect(seen).toEqual([{ a: 1 }]);
    expect(first?.cursor.offset).toBe(8);
    fs.appendFileSync(file, '2}\n{"c":3}\n');
    touchLater(file);
    const second = await readAppended(file, first?.cursor, { onRecord: (value) => seen.push(value) });
    expect(second?.reset).toBe(false);
    expect(seen).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
    expect(await readAppended(path.join(root, "missing.jsonl"), undefined, { onRecord() {} })).toBeUndefined();
  });

  it("starts over when the file shrank", async () => {
    const file = path.join(root, "y.jsonl");
    fs.writeFileSync(file, '{"a":1}\n{"b":2}\n');
    const first = await readAppended(file, undefined, { onRecord() {} });
    fs.writeFileSync(file, '{"z":0}\n');
    touchLater(file);
    let resets = 0;
    const seen: unknown[] = [];
    const second = await readAppended(file, first?.cursor, {
      onReset: () => resets++,
      onRecord: (value) => seen.push(value),
    });
    expect(second?.reset).toBe(true);
    expect(resets).toBe(1);
    expect(seen).toEqual([{ z: 0 }]);
  });
});
