// Incognito chats end to end (core.md §9.6): the REAL chat session with the REAL launcher, host bridge, bridge and
// guard extensions, checkpoint service and incognito folders, driving the REAL Pi (`--no-session`) against the
// scripted model. What matters here is the disk: no session file, no checkpoint, no guard output outside the
// chat's private folder, Pi's own saved shell output inside it, and the folder gone once the chat is.
// Run `node esbuild.mjs` first.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatSnapshot, UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostBridge } from "../../src/host/bridge";
import { createCheckpointService } from "../../src/host/checkpoint";
import { createPiLauncherWith } from "../../src/host/pi";
import type { ChatSession, HostActions, KeyValueStore, Logger, SessionConfig } from "../../src/host/ports";
import { guardLaunchEnv } from "../../src/host/services/models/guardEnv";
import { createChatSessionFactory } from "../../src/host/session";
import { createIncognitoFolders } from "../../src/host/session/incognitoDir";
import { type MockOpenAIServer, startMockOpenAIServer, text, toolCall } from "../mocks/openai-server";
import { assertNotRealPiHome, builtExtension, createPiSandbox, type PiSandbox, piBinPath } from "../mocks/pi-harness";

const PI_BIN = piBinPath();
const SECRET = "incognito-secret-7f3a";

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

class FakeActions implements HostActions {
  restartAnswer = true;
  async openFile() {}
  async openLink() {
    return true;
  }
  async copyToClipboard() {}
  async openDiff() {}
  async openSettings() {}
  showLogs() {}
  async openInTerminal() {}
  notifyNotice() {}
  async pickPiPath() {
    return false;
  }
  async openInstallGuide() {}
  async manageTrust() {}
  async confirmIncognitoRestart() {
    return this.restartAnswer;
  }
}

interface Rig {
  session: ChatSession;
  sandbox: PiSandbox;
  actions: FakeActions;
  logLines: string[];
  /** The incognito folders' root. */
  incognitoRoot: string;
}

let server: MockOpenAIServer;
let bridgePath = "";
let guardPath = "";
let storage = "";
const rigs: Rig[] = [];

beforeAll(() => {
  bridgePath = builtExtension("bridge");
  guardPath = builtExtension("guard");
});

beforeEach(async () => {
  server = await startMockOpenAIServer();
  storage = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-incognito-storage-"));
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

async function rig(files: Record<string, string> = {}): Promise<Rig> {
  const sandbox = createPiSandbox({ baseUrl: server.baseUrl, files });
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
  const tmpRoot = path.join(sandbox.root, "tmp");
  fs.mkdirSync(tmpRoot);
  const incognitoFolders = createIncognitoFolders({ tmpRoot });
  const actions = new FakeActions();
  const factory = createChatSessionFactory({
    launcher,
    createBridge: createHostBridge,
    actions,
    logger,
    // The guard goes last, so that it sees the final tool result.
    getExtensionPaths: () => [bridgePath, guardPath],
    // As the extension does: the guard of an incognito chat saves below the chat's folder (extension.ts).
    getLaunchEnv: async (options) =>
      guardLaunchEnv(
        { enabled: true, capTokens: 1_000 },
        options?.tempDir ? path.join(options.tempDir, "tool-output") : path.join(storage, "tool-output"),
      ),
    getConfig: () => ({ ...config }),
    isWorkspaceTrusted: () => true,
    workspaceFolders: () => [sandbox.cwd],
    homeDir: sandbox.home,
    workspaceStorage: new MemoryStore(),
    userStorage: new MemoryStore(),
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    checkpoints: createCheckpointService({ storageDir: storage, logger, gcDelayMs: -1 }),
    incognitoFolders,
  });
  const session = factory.create({ cwd: sandbox.cwd, incognito: true });
  const r: Rig = { session, sandbox, actions, logLines, incognitoRoot: incognitoFolders.root() };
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
  await new Promise((resolve) => setTimeout(resolve, 300));
  return snap;
}

async function send(r: Rig, message: string): Promise<void> {
  const result = await r.session.handleIntent({ kind: "send", text: message, delivery: "auto" });
  if (!result.ok) throw new Error(`send failed: ${result.error.code}: ${result.error.message}`);
}

/** Every file below `dir` (relative paths), or [] when it does not exist. */
function filesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

function users(snap: ChatSnapshot): UserRowVM[] {
  return snap.rows.filter((row): row is UserRowVM => row.kind === "user");
}

describe("incognito chat with the real Pi", () => {
  it("leaves Pi's and the guard's files only in its private folder, and no session file, checkpoint or log", async () => {
    const r = await rig({ "notes.txt": "keep me\n" });
    await r.session.handleIntent({ kind: "mode.set", mode: "auto" });
    // A long single-line output: Pi cuts it and saves the whole output in a temporary file of its own.
    const command = `node -e "process.stdout.write('${SECRET} ' + 'x'.repeat(120000))"`;
    server.enqueue(
      [toolCall("bash", { command }, { id: "b1" })],
      [text("Printed it.")],
      [toolCall("write", { path: "notes.txt", content: `${SECRET}\n` }, { id: "w1" })],
      [text("Overwrote it.")],
    );
    await send(r, `Print a long line (${SECRET})`);
    await settled(r);
    await send(r, "Overwrite the notes");
    const snap = await settled(r);
    expect(snap.session?.file).toBeUndefined();
    expect(fs.readFileSync(path.join(r.sandbox.cwd, "notes.txt"), "utf8")).toBe(`${SECRET}\n`);

    // Nothing in Pi's session folder, the shared checkpoint store or the guard's shared folder.
    expect(filesIn(path.join(r.sandbox.agentDir, "sessions"))).toEqual([]);
    expect(filesIn(path.join(storage, "checkpoints"))).toEqual([]);
    expect(filesIn(path.join(storage, "tool-output"))).toEqual([]);

    // Pi's saved shell output and the guard's full output are in the chat's private folder.
    const folders = fs.readdirSync(r.incognitoRoot);
    expect(folders).toHaveLength(1);
    const folder = path.join(r.incognitoRoot, folders[0] ?? "");
    const inside = filesIn(folder);
    expect(inside).toContain("owner.json");
    expect(inside.some((file) => /^pi-bash-[0-9a-f]+\.log$/.test(file))).toBe(true);
    expect(inside.some((file) => file.startsWith(`tool-output${path.sep}`))).toBe(true);

    // The log says at most that Pi was found (a line about the extension, not the chat).
    const chatLines = r.logLines.filter((line) => !line.startsWith("info Found Pi "));
    expect(chatLines).toEqual([]);
    expect(r.logLines.join("\n")).not.toContain(SECRET);

    // Code rewind works from memory. The row's checkpoint summary can arrive just after the run settles.
    const row = await until("the checkpoint on the second message", () => {
      const candidate = users(r.session.snapshot())[1];
      return candidate?.checkpoint ? candidate : undefined;
    });
    expect(row.checkpoint).toMatchObject({ files: 1 });
    const rewound = await r.session.handleIntent({ kind: "rewind", rowId: row.id, what: "code" });
    expect(rewound).toMatchObject({ ok: true, data: { restoredFiles: 1 } });
    expect(fs.readFileSync(path.join(r.sandbox.cwd, "notes.txt"), "utf8")).toBe("keep me\n");
    expect(filesIn(path.join(storage, "checkpoints"))).toEqual([]);

    await r.session.dispose();
    expect(fs.existsSync(folder)).toBe(false);
    expect(filesIn(path.join(r.sandbox.agentDir, "sessions"))).toEqual([]);
  });

  it("forks and rewinds the conversation in memory, still without a session file", async () => {
    const r = await rig();
    server.enqueue([text("First answer.")], [text("Second answer.")]);
    await send(r, "First question");
    await settled(r);
    await send(r, "Second question");
    const before = await settled(r);
    const second = users(before)[1];
    const forked = await r.session.handleIntent({ kind: "fork", rowId: second?.id ?? "" });
    expect(forked).toEqual({ ok: true, data: { cancelled: false } });
    const after = await settled(r);
    expect(users(after).map((row) => row.text)).toEqual(["First question"]);
    expect(after.session?.id).not.toBe(before.session?.id);
    expect(after.session?.file).toBeUndefined();
    expect(after.rows.some((row) => row.kind === "notice" && row.code === "forked")).toBe(true);
    expect(filesIn(path.join(r.sandbox.agentDir, "sessions"))).toEqual([]);
  });

  it("a confirmed restart starts an empty conversation and says that the old one is gone", async () => {
    const r = await rig();
    server.enqueue([text("Hello.")]);
    await send(r, "Hi");
    await settled(r);
    const restarted = await r.session.handleIntent({ kind: "process.restart" });
    expect(restarted).toEqual({ ok: true, data: null });
    const snap = await until("Pi ready again with the notice", () => {
      const s = r.session.snapshot();
      return s.link.state === "ready" && s.rows.some((row) => row.kind === "notice") ? s : undefined;
    });
    expect(users(snap)).toEqual([]);
    expect(snap.rows.map((row) => (row.kind === "notice" ? row.code : row.kind))).toEqual(["incognitoRestarted"]);
    expect(filesIn(path.join(r.sandbox.agentDir, "sessions"))).toEqual([]);
  });
});
