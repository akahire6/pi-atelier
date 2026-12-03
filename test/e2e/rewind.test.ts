// Checkpoints, rewind and the native diff round trip, end to end: the REAL chat session (createChatSessionFactory)
// with the REAL checkpoint service, launcher, host bridge and bundled bridge extension, driving the REAL Pi against
// the scripted model server. Run `node esbuild.mjs` first.
//
// The session is driven through `handleIntent` (and, for the diff editor, through the `onDecision` callback the
// VS Code layer would call) and observed through its snapshot, its UI actions, the files in the sandbox and the
// requests the model server received. Every test ends with the delta mirror equal to the snapshot.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { blobRelativePath, type JournalRecord, parseJournal } from "@shared/checkpoint";
import { applyBatch } from "@shared/protocol/delta";
import type { UiAction } from "@shared/protocol/messages";
import { type ChatSnapshot, type RowVM, type ToolCallVM, UI_LIMITS, type UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostBridge } from "../../src/host/bridge";
import { createCheckpointService, cwdHash } from "../../src/host/checkpoint";
import { createPiLauncherWith } from "../../src/host/pi";
import type {
  ChatSession,
  DiffRequest,
  HostActions,
  KeyValueStore,
  Logger,
  RewindConflictChoice,
  SessionConfig,
} from "../../src/host/ports";
import { createChatSessionFactory } from "../../src/host/session";
import {
  type MockOpenAIServer,
  messagesByRole,
  messageText,
  startMockOpenAIServer,
  text,
  toolCall,
  toolResults,
} from "../mocks/openai-server";
import { assertNotRealPiHome, builtExtension, createPiSandbox, type PiSandbox, piBinPath } from "../mocks/pi-harness";

const PI_BIN = piBinPath();

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

/** What the VS Code layer would do; the native diff and the conflict question are recorded instead of shown. */
class FakeActions implements HostActions {
  readonly diffs: DiffRequest[] = [];
  readonly closed: string[] = [];
  readonly conflictQuestions: string[][] = [];
  conflictAnswer: RewindConflictChoice = "skip";
  async openFile() {}
  async openLink() {
    return true;
  }
  async copyToClipboard() {}
  async openDiff(request: DiffRequest) {
    this.diffs.push(request);
  }
  closeDiff(key: string) {
    this.closed.push(key);
  }
  async confirmRewindConflicts(files: string[]) {
    this.conflictQuestions.push(files);
    return this.conflictAnswer;
  }
  async openSettings() {}
  showLogs() {}
  async openInTerminal() {}
  notifyNotice() {}
  async pickPiPath() {
    return false;
  }
  async openInstallGuide() {}
  async manageTrust() {}
}

interface Rig {
  session: ChatSession;
  actions: FakeActions;
  sandbox: PiSandbox;
  uiActions: UiAction[];
  mirror: { snapshot: ChatSnapshot; issues: unknown[] };
  logLines: string[];
}

let server: MockOpenAIServer;
let bridgePath = "";
let storage = "";
const rigs: Rig[] = [];

beforeAll(() => {
  bridgePath = builtExtension("bridge");
});

beforeEach(async () => {
  server = await startMockOpenAIServer();
  storage = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-storage-"));
});

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.session.dispose();
    r.sandbox.cleanup();
    if (process.env.DEBUG_SESSION === "1") console.log(r.logLines.join("\n"));
  }
  await server.close();
  fs.rmSync(storage, { recursive: true, force: true });
});

async function rig(
  options: { files?: Record<string, string>; config?: Partial<SessionConfig>; modelsJson?: unknown } = {},
): Promise<Rig> {
  const sandbox = createPiSandbox({
    baseUrl: server.baseUrl,
    files: options.files ?? {},
    ...(options.modelsJson ? { modelsJson: options.modelsJson } : {}),
  });
  assertNotRealPiHome(sandbox.agentDir, "agent dir");
  const logLines: string[] = [];
  const log =
    (level: string) =>
    (message: string, ...data: unknown[]) =>
      logLines.push(`${level} ${message}${data.length ? ` ${data.map((d) => String(d)).join(" ")}` : ""}`);
  const logger: Logger = { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
  const launcher = createPiLauncherWith(
    { getSettings: () => ({ path: PI_BIN, extraArgs: [], env: {} }), logger, minimumVersion: "1.0.2" },
    { processEnv: sandbox.env, homedir: sandbox.home, loadShellEnv: async () => undefined, knownDirs: async () => [] },
  );
  const actions = new FakeActions();
  const config: SessionConfig = {
    defaultMode: "ask",
    notifyWhenHidden: false,
    enterWhileStreaming: "steer",
    checkpointsEnabled: true,
    autoAllowReadOnlyShell: true,
    autoApproveWebSearch: true,
    webLocalFetch: "never",
    webAllowedDomains: [],
    ...options.config,
  };
  const factory = createChatSessionFactory({
    launcher,
    createBridge: createHostBridge,
    actions,
    logger,
    getExtensionPaths: () => [bridgePath],
    getConfig: () => ({ ...config }),
    isWorkspaceTrusted: () => true,
    workspaceFolders: () => [sandbox.cwd],
    homeDir: sandbox.home,
    workspaceStorage: new MemoryStore(),
    userStorage: new MemoryStore(),
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    checkpoints: createCheckpointService({ storageDir: storage, logger, gcDelayMs: -1 }),
  });
  const session = factory.create({ cwd: sandbox.cwd });
  const mirror = { snapshot: session.snapshot(), issues: [] as unknown[] };
  session.onBatch((batch) => {
    const result = applyBatch(mirror.snapshot, batch, (issue) => mirror.issues.push(issue));
    mirror.snapshot = result.status === "gap" ? session.snapshot() : result.snapshot;
  });
  session.onSnapshotInvalidated(() => {
    mirror.snapshot = session.snapshot();
  });
  const uiActions: UiAction[] = [];
  session.onUiAction((action) => uiActions.push(action));
  const r: Rig = { session, actions, sandbox, uiActions, mirror, logLines };
  rigs.push(r);
  session.setVisible(true);
  await until("Pi ready", () => session.snapshot().link.state === "ready");
  return r;
}

async function until<T>(what: string, check: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function settled(r: Rig): Promise<ChatSnapshot> {
  const snap = await until("the run to settle", () => {
    const s = r.session.snapshot();
    const rows = s.rows.filter((row) => row.kind === "user" || row.kind === "assistant");
    return s.run.phase === "idle" && !r.session.busy && rows.every((row) => row.entryId !== undefined) ? s : undefined;
  });
  // Checkpoints and branch pagers are refreshed right after the reconciliation.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return r.session.snapshot() ?? snap;
}

async function send(r: Rig, message: string) {
  const result = await r.session.handleIntent({ kind: "send", text: message, delivery: "auto" });
  if (!result.ok) throw new Error(`send failed: ${result.error.code}: ${result.error.message}`);
}

function users(snap: ChatSnapshot): UserRowVM[] {
  return snap.rows.filter((row): row is UserRowVM => row.kind === "user");
}

function tool(snap: ChatSnapshot, id: string): ToolCallVM {
  for (const row of snap.rows) {
    if (row.kind !== "assistant") continue;
    for (const block of row.blocks) if (block.kind === "tool" && block.call.id === id) return block.call;
  }
  throw new Error(`no tool card ${id}`);
}

function expectInSync(r: Rig): void {
  const host = r.session.snapshot();
  expect(r.mirror.issues).toEqual([]);
  expect(r.mirror.snapshot).toEqual(host);
}

const file = (r: Rig, rel: string) => path.join(r.sandbox.cwd, rel);
const bytes = (r: Rig, rel: string) => (fs.existsSync(file(r, rel)) ? fs.readFileSync(file(r, rel)) : null);
const notices = (snap: ChatSnapshot, code: string) =>
  snap.rows.filter((row: RowVM) => row.kind === "notice" && row.code === code);

/** The checkpoint store of the rig's folder (one per working directory). */
const storeDir = (r: Rig) => path.join(storage, "checkpoints", cwdHash(r.sandbox.cwd));

/** The journal as written on disk (empty when nothing was recorded). */
function journal(r: Rig): JournalRecord[] {
  const at = path.join(storeDir(r), "journal.jsonl");
  return fs.existsSync(at) ? parseJournal(fs.readFileSync(at, "utf8")).records : [];
}

/** Two models from the scripted server, so the model can change between a rewind and the resend. */
const twoModels = (baseUrl: string) => ({
  providers: {
    mock: {
      baseUrl,
      api: "openai-completions",
      apiKey: "none",
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
        supportsUsageInStreaming: true,
        supportsStrictMode: false,
        maxTokensField: "max_tokens",
      },
      models: ["mock-a", "mock-b"].map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        contextWindow: 32768,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
    },
  },
});

describe("checkpoints and rewind on the real Pi", () => {
  it("restores two turns of edits byte for byte when rewinding the code to turn 1", async () => {
    const original = "alpha\r\nbeta\r\ngamma\r\n";
    const r = await rig({ files: { "src/a.txt": original, "b.md": "# Title\n" } });
    expect(await r.session.handleIntent({ kind: "mode.set", mode: "acceptEdits" })).toEqual({ ok: true, data: null });

    server.enqueue(
      [
        toolCall("edit", { path: "src/a.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, { id: "e1" }),
        toolCall("write", { path: "src/new.ts", content: "export const created = true;\n" }, { id: "w1" }),
      ],
      [text("Turn one done.")],
    );
    await send(r, "First change");
    await settled(r);
    expect(bytes(r, "src/a.txt")?.toString()).toBe("alpha\r\nBETA\r\ngamma\r\n");

    server.enqueue(
      [
        toolCall("edit", { path: "src/a.txt", edits: [{ oldText: "gamma", newText: "GAMMA" }] }, { id: "e2" }),
        toolCall("edit", { path: "b.md", edits: [{ oldText: "Title", newText: "Changed" }] }, { id: "e3" }),
      ],
      [text("Turn two done.")],
    );
    await send(r, "Second change");
    let snap = await settled(r);
    expect(bytes(r, "src/a.txt")?.toString()).toBe("alpha\r\nBETA\r\nGAMMA\r\n");
    expect(bytes(r, "b.md")?.toString()).toBe("# Changed\n");

    const [first, second] = users(snap);
    if (!first || !second) throw new Error("two user rows expected");
    expect(first.checkpoint).toMatchObject({ files: 3 });
    expect(first.checkpoint?.incomplete).toBeUndefined();
    expect(second.checkpoint).toMatchObject({ files: 2 });

    const result = await r.session.handleIntent({ kind: "rewind", rowId: first.id, what: "code" });
    expect(result).toEqual({ ok: true, data: { restoredFiles: 3, conflicts: [], cancelled: false } });
    expect(bytes(r, "src/a.txt")?.equals(Buffer.from(original))).toBe(true);
    expect(bytes(r, "b.md")?.toString()).toBe("# Title\n");
    expect(bytes(r, "src/new.ts")).toBeNull();
    snap = r.session.snapshot();
    expect(notices(snap, "rewound")).toEqual([expect.objectContaining({ params: { files: 3 } })]);
    // Nothing is left to restore from the first message. The second one now offers the state after turn 1 (the
    // working tree has one timeline): a.txt with BETA and the created file. The conversation itself is unchanged.
    expect(users(snap).map((u) => u.checkpoint?.files)).toEqual([undefined, 2]);
    expect(users(snap)).toHaveLength(2);
    expect(r.actions.conflictQuestions).toEqual([]);
    expectInSync(r);
  });

  it("rewinds the conversation: the prompt returns to the composer and the next prompt starts a branch", async () => {
    const r = await rig();
    server.enqueue([text("Answer one.")], [text("Answer two.")]);
    await send(r, "Question one");
    await settled(r);
    await send(r, "Question two");
    let snap = await settled(r);
    const second = users(snap)[1];
    if (!second) throw new Error("no second user row");
    const leafBefore = snap.session?.leafId;

    const result = await r.session.handleIntent({ kind: "rewind", rowId: second.id, what: "conversation" });
    expect(result).toEqual({ ok: true, data: { restoredFiles: 0, conflicts: [], cancelled: false } });
    snap = r.session.snapshot();
    expect(users(snap).map((u) => u.text)).toEqual(["Question one"]);
    expect(snap.session?.leafId).not.toBe(leafBefore);
    expect(r.uiActions.filter((a) => a.t === "setDraft")).toEqual([{ t: "setDraft", text: "Question two" }]);

    server.enqueue((request) => [text(`Saw ${messagesByRole(request, "user").length} user messages.`)]);
    await send(r, "Question two, rephrased");
    snap = await settled(r);
    const userTexts = messagesByRole(server.lastRequest() ?? ({ messages: [] } as never), "user").map((m) =>
      messageText(m),
    );
    expect(userTexts).toEqual(["Question one", "Question two, rephrased"]);
    const branched = users(snap)[1];
    expect(branched).toMatchObject({ text: "Question two, rephrased", branch: { index: 2, count: 2 } });

    // The pager goes back to the first branch.
    const switched = await r.session.handleIntent({ kind: "branch.switch", rowId: branched?.id ?? "", index: 1 });
    expect(switched).toEqual({ ok: true, data: { cancelled: false } });
    snap = r.session.snapshot();
    expect(users(snap).map((u) => [u.text, u.branch])).toEqual([
      ["Question one", undefined],
      ["Question two", { index: 1, count: 2 }],
    ]);
    expect(snap.rows.filter((row) => row.kind === "assistant").length).toBe(2);
    expect(r.uiActions.filter((a) => a.t === "setDraft")).toHaveLength(1);

    // Labels go through the bridge and show at once.
    const row = users(snap)[1];
    expect(await r.session.handleIntent({ kind: "label.set", rowId: row?.id ?? "", label: "first try" })).toEqual({
      ok: true,
      data: null,
    });
    expect(users(r.session.snapshot())[1]?.label).toBe("first try");
    expectInSync(r);
  });

  it("rewinds both: files first, then the conversation", async () => {
    const r = await rig({ files: { "notes.txt": "keep me\n" } });
    await r.session.handleIntent({ kind: "mode.set", mode: "auto" });
    server.enqueue(
      [toolCall("write", { path: "notes.txt", content: "overwritten\n" }, { id: "w1" })],
      [text("Overwrote it.")],
    );
    await send(r, "Overwrite the notes");
    const snap = await settled(r);
    expect(bytes(r, "notes.txt")?.toString()).toBe("overwritten\n");
    const row = users(snap)[0];
    expect(row?.checkpoint).toMatchObject({ files: 1 });

    const result = await r.session.handleIntent({ kind: "rewind", rowId: row?.id ?? "", what: "both" });
    expect(result).toEqual({ ok: true, data: { restoredFiles: 1, conflicts: [], cancelled: false } });
    expect(bytes(r, "notes.txt")?.toString()).toBe("keep me\n");
    expect(users(r.session.snapshot())).toEqual([]);
    expect(r.uiActions.filter((a) => a.t === "setDraft")).toEqual([{ t: "setDraft", text: "Overwrite the notes" }]);

    // A cancelled code step stops the conversation step.
    server.enqueue([toolCall("write", { path: "notes.txt", content: "again\n" }, { id: "w2" })], [text("Done.")]);
    await send(r, "Overwrite again");
    const again = users(await settled(r))[0];
    fs.writeFileSync(file(r, "notes.txt"), "edited by hand\n");
    r.actions.conflictAnswer = "cancel";
    const cancelled = await r.session.handleIntent({ kind: "rewind", rowId: again?.id ?? "", what: "both" });
    expect(cancelled).toEqual({ ok: true, data: { restoredFiles: 0, conflicts: [], cancelled: true } });
    expect(r.actions.conflictQuestions).toEqual([["notes.txt"]]);
    expect(users(r.session.snapshot()).map((u) => u.text)).toEqual(["Overwrite again"]);
    expect(bytes(r, "notes.txt")?.toString()).toBe("edited by hand\n");
    expectInSync(r);
  });

  it("reports a file changed outside the agent and leaves it alone", async () => {
    const r = await rig({ files: { "a.txt": "a1\n", "b.txt": "b1\n" } });
    await r.session.handleIntent({ kind: "mode.set", mode: "acceptEdits" });
    server.enqueue(
      [
        toolCall("edit", { path: "a.txt", edits: [{ oldText: "a1", newText: "a2" }] }, { id: "ea" }),
        toolCall("edit", { path: "b.txt", edits: [{ oldText: "b1", newText: "b2" }] }, { id: "eb" }),
      ],
      [text("Both edited.")],
    );
    await send(r, "Edit both");
    const snap = await settled(r);
    fs.writeFileSync(file(r, "b.txt"), "b edited by the user\n");

    const result = await r.session.handleIntent({ kind: "rewind", rowId: users(snap)[0]?.id ?? "", what: "code" });
    expect(result).toEqual({ ok: true, data: { restoredFiles: 1, conflicts: ["b.txt"], cancelled: false } });
    expect(r.actions.conflictQuestions).toEqual([["b.txt"]]);
    expect(bytes(r, "a.txt")?.toString()).toBe("a1\n");
    expect(bytes(r, "b.txt")?.toString()).toBe("b edited by the user\n");
    expect(r.uiActions).toContainEqual(
      expect.objectContaining({
        t: "toast",
        toast: expect.objectContaining({ code: "rewindConflicts", params: { files: 1 } }),
      }),
    );
    expectInSync(r);
  });

  it("marks turns that ran shell commands as incomplete", async () => {
    const r = await rig({ files: { "a.txt": "x\n" } });
    await r.session.handleIntent({ kind: "mode.set", mode: "auto" });
    server.enqueue(
      [toolCall("bash", { command: "echo hi > made-by-shell.txt" }, { id: "sh" })],
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] }, { id: "ed" })],
      [text("Done.")],
    );
    await send(r, "Shell and edit");
    const snap = await settled(r);
    expect(users(snap)[0]?.checkpoint).toMatchObject({ files: 1, incomplete: true });
    expectInSync(r);
  });

  it("accepts a proposal edited in the diff editor: the user's version is written and the model is told", async () => {
    const r = await rig({ files: { "app.txt": "one\ntwo\nthree\n" } });
    server.enqueue(
      [toolCall("edit", { path: "app.txt", edits: [{ oldText: "two", newText: "TWO" }] }, { id: "ed1" })],
      (request) => [text(`Result: ${toolResults(request)[0]?.text ?? ""}`)],
    );
    await send(r, "Capitalize two");
    const approval = await until("the approval", () => r.session.snapshot().approvals[0]);
    expect(approval).toMatchObject({ kind: "edit", canEdit: true });

    expect(await r.session.handleIntent({ kind: "approval.openDiff", id: approval.id })).toEqual({
      ok: true,
      data: null,
    });
    const request = r.actions.diffs[0];
    expect(request).toMatchObject({
      before: "one\ntwo\nthree\n",
      after: "one\nTWO\nthree\n",
      title: "app.txt",
      approvalId: approval.id,
    });
    if (!request?.onDecision || !request.key) throw new Error("the proposal has no decision callback");
    request.onDecision({ accept: true, content: "one\nTwo (mine)\nthree\n" });

    const snap = await settled(r);
    expect(bytes(r, "app.txt")?.toString()).toBe("one\nTwo (mine)\nthree\n");
    expect(r.actions.closed).toContain(request.key);
    expect(tool(snap, "ed1")).toMatchObject({ phase: "done", userEdited: true });
    const result = toolResults(server.lastRequest() ?? ({ messages: [] } as never))[0]?.text ?? "";
    expect(result).toContain("the user edited your proposed change before approving it");
    expect(result).toContain("+Two (mine)");

    // The finished change opens read-only from the checkpoint, and rewinding restores the original.
    expect(await r.session.handleIntent({ kind: "open.diff", toolCallId: "ed1" })).toEqual({ ok: true, data: null });
    expect(r.actions.diffs[1]).toMatchObject({ before: "one\ntwo\nthree\n", after: "one\nTwo (mine)\nthree\n" });
    expect(r.actions.diffs[1]?.onDecision).toBeUndefined();
    const rewound = await r.session.handleIntent({ kind: "rewind", rowId: users(snap)[0]?.id ?? "", what: "code" });
    expect(rewound).toMatchObject({ ok: true, data: { restoredFiles: 1 } });
    expect(bytes(r, "app.txt")?.toString()).toBe("one\ntwo\nthree\n");
    expectInSync(r);
  });

  it("labels and forks by entry id (the session tree view)", async () => {
    const r = await rig();
    server.enqueue([text("One.")], [text("Two.")]);
    await send(r, "First prompt");
    await settled(r);
    await send(r, "Second prompt");
    const snap = await settled(r);
    const second = users(snap)[1];
    const entryId = second?.entryId ?? "";
    expect(await r.session.handleIntent({ kind: "label.setEntry", entryId, label: "checkpoint" })).toEqual({
      ok: true,
      data: null,
    });
    expect(users(r.session.snapshot())[1]?.label).toBe("checkpoint");
    expect(await r.session.handleIntent({ kind: "label.setEntry", entryId, label: null })).toEqual({
      ok: true,
      data: null,
    });
    expect(users(r.session.snapshot())[1]?.label).toBeUndefined();

    const sessionId = snap.session?.id;
    expect(await r.session.handleIntent({ kind: "fork.entry", entryId })).toEqual({
      ok: true,
      data: { cancelled: false },
    });
    const forked = r.session.snapshot();
    expect(forked.session?.id).not.toBe(sessionId);
    expect(users(forked).map((u) => u.text)).toEqual(["First prompt"]);
    expect(notices(forked, "forked")).toHaveLength(1);
    expect(r.uiActions.filter((a) => a.t === "setDraft")).toEqual([{ t: "setDraft", text: "Second prompt" }]);
    expectInSync(r);
  });

  it("closes the diff editor when the proposal is decided in the chat, and refuses rewinds while busy", async () => {
    const r = await rig({ files: { "z.txt": "z\n" } });
    server.enqueue(
      [toolCall("edit", { path: "z.txt", edits: [{ oldText: "z", newText: "Z" }] }, { id: "ez" })],
      [text("ok")],
    );
    await send(r, "Edit z");
    const approval = await until("the approval", () => r.session.snapshot().approvals[0]);
    await r.session.handleIntent({ kind: "approval.openDiff", id: approval.id });
    const key = r.actions.diffs[0]?.key;
    const busy = await r.session.handleIntent({
      kind: "rewind",
      rowId: users(r.session.snapshot())[0]?.id ?? "",
      what: "code",
    });
    expect(busy).toMatchObject({ ok: false, error: { code: "busy" } });
    await r.session.handleIntent({ kind: "approval.resolve", id: approval.id, decision: "deny" });
    await settled(r);
    expect(r.actions.closed).toEqual([key]);
    expect(bytes(r, "z.txt")?.toString()).toBe("z\n");
    expectInSync(r);
  });
});

describe("a rewind never destroys the user's own work", () => {
  it("records nothing for an edit whose gate was re-issued and then denied (F1)", async () => {
    const r = await rig({ files: { "app.txt": "one\n" } });
    server.enqueue(
      [toolCall("edit", { path: "app.txt", edits: [{ oldText: "one", newText: "ONE" }] }, { id: "ed1" })],
      [text("ok")],
    );
    await send(r, "Capitalize");
    const first = await until("the approval", () => r.session.snapshot().approvals[0]);
    // The user edits the file by hand while the approval waits, then clicks Allow: the file no longer matches the
    // proposal, so the bridge asks again with a fresh preview (rev 1), and the user denies that.
    fs.writeFileSync(file(r, "app.txt"), "one\nuser line\n");
    expect(await r.session.handleIntent({ kind: "approval.resolve", id: first.id, decision: "allow" })).toEqual({
      ok: true,
      data: null,
    });
    const second = await until("the re-issued approval", () => {
      const approval = r.session.snapshot().approvals[0];
      return approval && approval.rev > first.rev ? approval : undefined;
    });
    expect(await r.session.handleIntent({ kind: "approval.resolve", id: second.id, decision: "deny" })).toEqual({
      ok: true,
      data: null,
    });
    const snap = await settled(r);
    expect(tool(snap, "ed1").phase).toBe("denied");
    expect(bytes(r, "app.txt")?.toString()).toBe("one\nuser line\n");

    // The journal has no edit record, the row offers no checkpoint, and a code rewind changes nothing.
    expect(journal(r).filter((record) => record.toolCallId === "ed1")).toEqual([]);
    const row = users(snap)[0];
    expect(row?.checkpoint).toBeUndefined();
    const rewound = await r.session.handleIntent({ kind: "rewind", rowId: row?.id ?? "", what: "code" });
    expect(rewound).toEqual({ ok: true, data: { restoredFiles: 0, conflicts: [], cancelled: false } });
    expect(r.actions.conflictQuestions).toEqual([]);
    expect(bytes(r, "app.txt")?.toString()).toBe("one\nuser line\n");
    expectInSync(r);
  });

  it("removes the folders the agent created, and leaves files it cannot save first alone (F22, S13)", async () => {
    const r = await rig({ files: { "data.txt": "text\n" } });
    await r.session.handleIntent({ kind: "mode.set", mode: "acceptEdits" });
    server.enqueue(
      [
        toolCall("write", { path: "pkg/util/new.ts", content: "export {};\n" }, { id: "w1" }),
        toolCall("write", { path: "data.txt", content: "agent text\n" }, { id: "w2" }),
      ],
      [text("Written.")],
    );
    await send(r, "Write things");
    const snap = await settled(r);
    expect(bytes(r, "pkg/util/new.ts")?.toString()).toBe("export {};\n");
    // Afterwards something outside the agent made data.txt binary: its content cannot be kept, so no overwrite.
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]);
    fs.writeFileSync(file(r, "data.txt"), binary);
    r.actions.conflictAnswer = "overwrite";

    const rewound = await r.session.handleIntent({ kind: "rewind", rowId: users(snap)[0]?.id ?? "", what: "code" });
    expect(rewound).toEqual({ ok: true, data: { restoredFiles: 1, conflicts: ["data.txt"], cancelled: false } });
    expect(r.actions.conflictQuestions).toEqual([]);
    expect(bytes(r, "data.txt")?.equals(binary)).toBe(true);
    expect(bytes(r, "pkg/util/new.ts")).toBeNull();
    expect(fs.existsSync(file(r, "pkg"))).toBe(false);

    // The store holds file contents (.env included): private to the user.
    if (process.platform !== "win32") {
      const mode = (p: string) => fs.statSync(p).mode & 0o777;
      expect(mode(storeDir(r))).toBe(0o700);
      expect(mode(path.join(storeDir(r), "journal.jsonl"))).toBe(0o600);
      const pre = journal(r).find((record) => record.kind === "write" && record.pre !== null);
      const blob = pre && "pre" in pre && pre.pre ? path.join(storeDir(r), blobRelativePath(pre.pre)) : "";
      expect(mode(blob)).toBe(0o600);
    }
    expectInSync(r);
  });

  it("keeps the branch pager when the model changed between a rewind and the resend (F15)", async () => {
    const r = await rig({ modelsJson: twoModels(server.baseUrl) });
    server.enqueue([text("A1")], [text("A2")], [text("A2 again")]);
    await send(r, "Q1");
    await settled(r);
    await send(r, "Q2");
    let snap = await settled(r);
    const rewound = await r.session.handleIntent({
      kind: "rewind",
      rowId: users(snap)[1]?.id ?? "",
      what: "conversation",
    });
    expect(rewound).toMatchObject({ ok: true, data: { cancelled: false } });
    const other = snap.model?.id === "mock-a" ? "mock-b" : "mock-a";
    expect(await r.session.handleIntent({ kind: "model.set", provider: "mock", id: other })).toEqual({
      ok: true,
      data: null,
    });
    await send(r, "Q2 rephrased");
    snap = await settled(r);
    expect(users(snap).map((u) => [u.text, u.branch])).toEqual([
      ["Q1", undefined],
      ["Q2 rephrased", { index: 2, count: 2 }],
    ]);

    // After the switch the session is rebuilt from its file: the pager is still there, on both branches.
    const back = await r.session.handleIntent({ kind: "branch.switch", rowId: users(snap)[1]?.id ?? "", index: 1 });
    expect(back).toEqual({ ok: true, data: { cancelled: false } });
    snap = r.session.snapshot();
    expect(users(snap).map((u) => [u.text, u.branch])).toEqual([
      ["Q1", undefined],
      ["Q2", { index: 1, count: 2 }],
    ]);
    const again = await r.session.handleIntent({ kind: "branch.switch", rowId: users(snap)[1]?.id ?? "", index: 2 });
    expect(again).toEqual({ ok: true, data: { cancelled: false } });
    expect(users(r.session.snapshot()).map((u) => u.branch)).toEqual([undefined, { index: 2, count: 2 }]);
    expectInSync(r);
  });

  it("gives rows loaded by paging their current checkpoints (F14)", async () => {
    const r = await rig({ files: { "a.txt": "one\n" } });
    await r.session.handleIntent({ kind: "mode.set", mode: "acceptEdits" });
    const turns = UI_LIMITS.pageTurns + 2;
    for (let i = 1; i <= turns; i++) {
      server.enqueue([text(`answer ${i}`)]);
      await send(r, `q${i}`);
      await until("the turn to settle", () => {
        const s = r.session.snapshot();
        return s.run.phase === "idle" && !r.session.busy && users(s).every((u) => u.entryId !== undefined);
      });
    }
    // Reload: only the last page is on screen; the first turns are decorated now, while there is nothing to restore.
    await r.session.handleIntent({ kind: "process.restart" });
    await until("Pi ready again", () => r.session.snapshot().link.state === "ready");
    expect(r.session.snapshot().page.hasMoreBefore).toBe(true);
    server.enqueue(
      [toolCall("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] }, { id: "e1" })],
      [text("Edited.")],
    );
    await send(r, "edit it");
    await settled(r);

    const loaded = await r.session.handleIntent({ kind: "rows.loadBefore" });
    expect(loaded).toMatchObject({ ok: true });
    const first = await until("the paged rows' checkpoints", () => {
      const row = users(r.session.snapshot())[0];
      return row?.text === "q1" && row.checkpoint ? row : undefined;
    });
    expect(first.checkpoint).toMatchObject({ files: 1 });
    const rewound = await r.session.handleIntent({ kind: "rewind", rowId: first.id, what: "code" });
    expect(rewound).toEqual({ ok: true, data: { restoredFiles: 1, conflicts: [], cancelled: false } });
    expect(bytes(r, "a.txt")?.toString()).toBe("one\n");
    expectInSync(r);
  });
});
