// Plan mode completion and finishing a run that failed or was cut off, end to end: the REAL chat session on the
// REAL launcher, host bridge and bundled bridge extension, driving the REAL Pi against the scripted model server.
// Run `node esbuild.mjs` first.
//
//   plan     edits are refused with the plan-mode reason, the final answer becomes the plan card, `plan.resolve`
//            revises (staying in plan mode) or executes (switching mode, sending a visible message), and entering
//            and leaving plan mode each add exactly one visible notice for the model.
//   retry    `again` after an HTTP 500 sends the request once more (the failed attempt stays as a sibling branch);
//            `continue` after a `length` stop sends a visible "Continue.".

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyBatch } from "@shared/protocol/delta";
import type { AssistantRowVM, ChatSnapshot, CustomRowVM, UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostBridge } from "../../src/host/bridge";
import { createPiLauncherWith } from "../../src/host/pi";
import type { ChatSession, HostActions, KeyValueStore, Logger, SessionConfig } from "../../src/host/ports";
import { createChatSessionFactory } from "../../src/host/session";
import { CONTINUE_TEXT, EXECUTE_PLAN_TEXT } from "../../src/host/session/intents/history";
import {
  finish,
  httpError,
  lastUserText,
  type MockOpenAIServer,
  messagesByRole,
  messageText,
  startMockOpenAIServer,
  text,
  toolCall,
  toolResults,
  usage,
} from "../mocks/openai-server";
import {
  assertNotRealPiHome,
  builtExtension,
  createPiSandbox,
  type PiSandbox,
  type PiSandboxOptions,
  piBinPath,
} from "../mocks/pi-harness";

const PI_BIN = piBinPath();
/** The refusal `decide()` gives an edit in plan mode (src/shared/approval.ts). */
const PLAN_REASON = "Plan mode is active: files cannot be changed. Describe the change in your plan instead.";
const MAX_TOKENS = 64;

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

const actions: HostActions = {
  async openFile() {},
  async openLink() {
    return true;
  },
  async copyToClipboard() {},
  async openDiff() {},
  async openSettings() {},
  showLogs() {},
  async openInTerminal() {},
  notifyNotice() {},
  async pickPiPath() {
    return false;
  },
  async openInstallGuide() {},
  async manageTrust() {},
};

interface Rig {
  session: ChatSession;
  sandbox: PiSandbox;
  mirror: { snapshot: ChatSnapshot; issues: unknown[] };
}

let server: MockOpenAIServer;
let bridgePath = "";
const rigs: Rig[] = [];

beforeAll(() => {
  bridgePath = builtExtension("bridge");
});
beforeEach(async () => {
  server = await startMockOpenAIServer();
});
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.session.dispose();
    r.sandbox.cleanup();
  }
  await server.close();
});

async function rig(sandboxOptions: Omit<PiSandboxOptions, "baseUrl"> = {}): Promise<Rig> {
  const sandbox = createPiSandbox({
    baseUrl: server.baseUrl,
    model: { maxTokens: MAX_TOKENS },
    // Pi's own automatic retry would hide the HTTP error from the session.
    settings: { retry: { enabled: false } },
    ...sandboxOptions,
  });
  assertNotRealPiHome(sandbox.agentDir, "agent dir");
  const silent = () => {};
  const logger: Logger = { debug: silent, info: silent, warn: silent, error: silent };
  const launcher = createPiLauncherWith(
    { getSettings: () => ({ path: PI_BIN, extraArgs: [], env: {} }), logger, minimumVersion: "1.0.2" },
    { processEnv: sandbox.env, homedir: sandbox.home, loadShellEnv: async () => undefined, knownDirs: async () => [] },
  );
  const config: SessionConfig = {
    defaultMode: "ask",
    notifyWhenHidden: false,
    enterWhileStreaming: "steer",
    checkpointsEnabled: true,
    autoAllowReadOnlyShell: true,
    autoApproveWebSearch: true,
    webLocalFetch: "never",
    webAllowedDomains: [],
  };
  const session = createChatSessionFactory({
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
  }).create({ cwd: sandbox.cwd });
  const mirror = { snapshot: session.snapshot(), issues: [] as unknown[] };
  session.onBatch((batch) => {
    const result = applyBatch(mirror.snapshot, batch, (issue) => mirror.issues.push(issue));
    mirror.snapshot = result.status === "gap" ? session.snapshot() : result.snapshot;
  });
  session.onSnapshotInvalidated(() => {
    mirror.snapshot = session.snapshot();
  });
  const r: Rig = { session, sandbox, mirror };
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
  await until("the run to settle", () => {
    const s = r.session.snapshot();
    const rows = s.rows.filter((row) => row.kind === "user" || row.kind === "assistant");
    return s.run.phase === "idle" && !r.session.busy && rows.every((row) => row.entryId !== undefined);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return r.session.snapshot();
}

async function send(r: Rig, message: string) {
  const result = await r.session.handleIntent({ kind: "send", text: message, delivery: "auto" });
  if (!result.ok) throw new Error(`send failed: ${result.error.code}: ${result.error.message}`);
}

const users = (snap: ChatSnapshot) => snap.rows.filter((row): row is UserRowVM => row.kind === "user");
const assistants = (snap: ChatSnapshot) => snap.rows.filter((row): row is AssistantRowVM => row.kind === "assistant");
const planNotices = (snap: ChatSnapshot) =>
  snap.rows.filter((row): row is CustomRowVM => row.kind === "custom" && row.customType === "pia-plan");

function expectInSync(r: Rig): void {
  const host = r.session.snapshot();
  expect(r.mirror.issues).toEqual([]);
  expect(r.mirror.snapshot).toEqual(host);
}

describe("plan mode on the real Pi", () => {
  it("refuses edits, offers the answer as a plan, revises it, then executes it in Ask mode", async () => {
    const r = await rig({ files: { "app.txt": "old\n" } });
    expect(await r.session.handleIntent({ kind: "mode.set", mode: "plan" })).toEqual({ ok: true, data: null });

    server.enqueue(
      [toolCall("edit", { path: "app.txt", edits: [{ oldText: "old", newText: "new" }] }, { id: "e1" })],
      (request) => [text(`Refused: ${toolResults(request)[0]?.text}\n\n1. Change old to new`)],
    );
    await send(r, "Change the file");
    let snap = await settled(r);
    expect(fs.readFileSync(path.join(r.sandbox.cwd, "app.txt"), "utf8")).toBe("old\n");
    expect(toolResults(server.lastRequest() ?? ({ messages: [] } as never))[0]?.text).toBe(PLAN_REASON);
    const answer = assistants(snap).at(-1);
    expect(snap.plan).toEqual({ rowId: answer?.id, markdown: `Refused: ${PLAN_REASON}\n\n1. Change old to new` });
    expect(planNotices(snap)).toHaveLength(1);
    expect(planNotices(snap)[0]?.details).toEqual({ active: true });

    // Revise: the feedback goes out as a visible message, plan mode stays, the new answer is the new plan.
    server.enqueue([text("1. Change old to new\n2. Add a test")]);
    expect(
      await r.session.handleIntent({ kind: "plan.resolve", action: "revise", feedback: "Add a test too" }),
    ).toEqual({ ok: true, data: null });
    snap = await settled(r);
    expect(snap.mode).toBe("plan");
    expect(users(snap).at(-1)?.text).toBe("Add a test too");
    expect(snap.plan?.markdown).toBe("1. Change old to new\n2. Add a test");
    expect(planNotices(snap)).toHaveLength(1);

    // Execute: Ask mode, a visible message starts the work, and the edit asks for approval like any other.
    server.enqueue(
      [toolCall("edit", { path: "app.txt", edits: [{ oldText: "old", newText: "new" }] }, { id: "e2" })],
      [text("Implemented.")],
    );
    expect(await r.session.handleIntent({ kind: "plan.resolve", action: "execute" })).toEqual({ ok: true, data: null });
    expect(r.session.snapshot().mode).toBe("ask");
    expect(r.session.snapshot().plan).toBeUndefined();
    const approval = await until("the edit approval", () => r.session.snapshot().approvals[0]);
    expect(approval).toMatchObject({ kind: "edit", toolCallId: "e2" });
    await r.session.handleIntent({ kind: "approval.resolve", id: approval.id, decision: "allow" });
    snap = await settled(r);
    expect(fs.readFileSync(path.join(r.sandbox.cwd, "app.txt"), "utf8")).toBe("new\n");
    expect(users(snap).at(-1)?.text).toBe(EXECUTE_PLAN_TEXT);
    expect(snap.plan).toBeUndefined();
    // Exactly one notice for entering and one for leaving, both visible and sent to the model.
    expect(planNotices(snap).map((n) => [n.display, n.details])).toEqual([
      [true, { active: true }],
      [true, { active: false }],
    ]);
    // The request that started the execution carried the leave notice after the visible user message.
    // (Pi sends extension messages to the model with the user role.)
    const execRequest = server.requests.find((req) =>
      messagesByRole(req, "user").some((m) => messageText(m) === EXECUTE_PLAN_TEXT),
    );
    const userTexts = messagesByRole(execRequest ?? ({ messages: [] } as never), "user").map((m) => messageText(m));
    expect(userTexts.slice(-2)).toEqual([EXECUTE_PLAN_TEXT, expect.stringContaining("Plan mode is off")]);
    expect(userTexts.filter((t) => t.startsWith("Plan mode is on"))).toHaveLength(1);
    expectInSync(r);
  });

  it("keeps planning: dismisses the card and stays in plan mode; execute with auto-edit runs without asking", async () => {
    const r = await rig({ files: { "b.txt": "b\n" } });
    await r.session.handleIntent({ kind: "mode.set", mode: "plan" });
    server.enqueue([text("1. Capitalize b")]);
    await send(r, "Plan it");
    let snap = await settled(r);
    expect(snap.plan?.markdown).toBe("1. Capitalize b");
    expect(await r.session.handleIntent({ kind: "plan.resolve", action: "keepPlanning" })).toEqual({
      ok: true,
      data: null,
    });
    snap = r.session.snapshot();
    expect(snap.plan).toBeUndefined();
    expect(snap.mode).toBe("plan");

    server.enqueue(
      [toolCall("edit", { path: "b.txt", edits: [{ oldText: "b", newText: "B" }] }, { id: "eb" })],
      [text("Done.")],
    );
    await r.session.handleIntent({ kind: "plan.resolve", action: "executeAcceptEdits" });
    snap = await settled(r);
    expect(snap.mode).toBe("acceptEdits");
    expect(fs.readFileSync(path.join(r.sandbox.cwd, "b.txt"), "utf8")).toBe("B\n");
    expect(planNotices(snap)).toHaveLength(2);
    expectInSync(r);
  });
});

describe("retrying on the real Pi", () => {
  it("sends the failed request again after an HTTP 500; the model sees it once", async () => {
    const r = await rig();
    server.enqueue([httpError(500, { error: { message: "mock overload", type: "server_error" } })]);
    await send(r, "Hello there");
    let snap = await settled(r);
    const failed = assistants(snap).at(-1);
    expect(failed).toMatchObject({ status: "error" });

    server.enqueue((request) => [text(`Recovered after ${messagesByRole(request, "user").length} user message(s).`)]);
    expect(await r.session.handleIntent({ kind: "retry", rowId: failed?.id ?? "", how: "again" })).toEqual({
      ok: true,
      data: null,
    });
    snap = await settled(r);
    const last = server.lastRequest();
    expect(messagesByRole(last ?? ({ messages: [] } as never), "user").map((m) => messageText(m))).toEqual([
      "Hello there",
    ]);
    expect(users(snap)).toEqual([expect.objectContaining({ text: "Hello there", branch: { index: 2, count: 2 } })]);
    expect(assistants(snap).map((a) => a.status)).toEqual(["stop"]);
    expect(assistants(snap)[0]?.blocks).toEqual([
      { kind: "text", text: "Recovered after 1 user message(s).", done: true },
    ]);
    expectInSync(r);
  });

  it("continues after a reply was cut off by the length limit", async () => {
    const r = await rig();
    server.enqueue([
      text("The first half of a long answer"),
      usage({ prompt_tokens: 10, completion_tokens: MAX_TOKENS }),
      finish("length"),
    ]);
    await send(r, "Write a long answer");
    let snap = await settled(r);
    const cut = assistants(snap).at(-1);
    expect(cut).toMatchObject({ status: "length" });
    expect(await r.session.handleIntent({ kind: "retry", rowId: cut?.id ?? "", how: "again" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });

    server.enqueue((request) => [text(`…and the rest (after "${lastUserText(request)}").`)]);
    expect(await r.session.handleIntent({ kind: "retry", rowId: cut?.id ?? "", how: "continue" })).toEqual({
      ok: true,
      data: null,
    });
    snap = await settled(r);
    expect(users(snap).map((u) => u.text)).toEqual(["Write a long answer", CONTINUE_TEXT]);
    const request = server.lastRequest();
    expect(messageText(messagesByRole(request ?? ({ messages: [] } as never), "assistant").at(-1))).toContain(
      "The first half",
    );
    expect(assistants(snap).at(-1)?.blocks).toEqual([
      { kind: "text", text: `…and the rest (after "${CONTINUE_TEXT}").`, done: true },
    ]);
    expectInSync(r);
  });
});
