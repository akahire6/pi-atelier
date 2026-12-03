// Attachments end to end: the REAL chat session (createChatSessionFactory) with a scripted editor context
// (FakeIde), the real launcher, host bridge and bundled bridge extension, and the REAL Pi against the scripted
// model server. Run `node esbuild.mjs` first (the session gets dist/pi-extensions/bridge.mjs).
//
// Checked here:
//  - transparency: the text the model receives as the user message is exactly the user row's `sentText`, which is
//    the typed text plus the expanded tray (a selection pasted under `@path#Lx-Ly`, a file as `@path`);
//  - images reach the model as image parts of the same user message when the model declares image input;
//  - the tray is emptied by the send, and the user row records what was typed and the chips.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { applyBatch, type DeltaIssue } from "@shared/protocol/delta";
import type { ChatSnapshot, UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostBridge } from "../../src/host/bridge";
import { FakeIde, selectionOf } from "../../src/host/ide/testing";
import { createPiLauncherWith } from "../../src/host/pi";
import type { ChatSession, HostActions, KeyValueStore, Logger } from "../../src/host/ports";
import { createChatSessionFactory } from "../../src/host/session";
import {
  lastUserText,
  type MockOpenAIServer,
  messagesByRole,
  startMockOpenAIServer,
  text,
} from "../mocks/openai-server";
import { assertNotRealPiHome, builtExtension, createPiSandbox, type PiSandbox, piBinPath } from "../mocks/pi-harness";

const PI_BIN = piBinPath();
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const AUTH_TS = [
  "export function refresh(token: string) {",
  "  if (!token) return null;",
  "  return renew(token);",
  "}",
];

class MemoryStore implements KeyValueStore {
  private readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

const noActions: HostActions = {
  openFile: async () => {},
  openLink: async () => true,
  copyToClipboard: async () => {},
  openDiff: async () => {},
  openSettings: async () => {},
  showLogs: () => {},
  openInTerminal: async () => {},
  notifyNotice: () => {},
  pickPiPath: async () => false,
  openInstallGuide: async () => {},
  manageTrust: async () => {},
};

/** The webview's side: applies every batch with the shared `applyBatch`. */
class Mirror {
  snapshot: ChatSnapshot;
  readonly issues: DeltaIssue[] = [];
  constructor(private readonly session: ChatSession) {
    this.snapshot = session.snapshot();
    session.onBatch((batch) => {
      const result = applyBatch(this.snapshot, batch, (issue) => this.issues.push(issue));
      this.snapshot = result.status === "gap" ? session.snapshot() : result.snapshot;
    });
    session.onSnapshotInvalidated(() => {
      this.snapshot = session.snapshot();
    });
  }
  expectInSync(): void {
    const host = this.session.snapshot();
    expect(this.issues).toEqual([]);
    expect(this.snapshot).toEqual(host);
  }
}

interface Rig {
  session: ChatSession;
  ide: FakeIde;
  mirror: Mirror;
  sandbox: PiSandbox;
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

async function rig(options: { vision: boolean }): Promise<Rig> {
  const sandbox = createPiSandbox({
    baseUrl: server.baseUrl,
    model: { input: options.vision ? ["text", "image"] : ["text"] },
    files: { "src/auth.ts": `${AUTH_TS.join("\n")}\n`, "README.md": "# demo\n" },
  });
  assertNotRealPiHome(sandbox.agentDir, "agent dir");
  assertNotRealPiHome(sandbox.home, "home");
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
  const launcher = createPiLauncherWith(
    { getSettings: () => ({ path: PI_BIN, extraArgs: [], env: {} }), logger, minimumVersion: "1.0.2" },
    { processEnv: sandbox.env, homedir: sandbox.home, loadShellEnv: async () => undefined, knownDirs: async () => [] },
  );
  const ide = new FakeIde().withFiles(sandbox.cwd, ["src/auth.ts", "README.md"]);
  const factory = createChatSessionFactory({
    launcher,
    createBridge: createHostBridge,
    actions: noActions,
    logger,
    getExtensionPaths: () => [bridgePath],
    getConfig: () => ({
      defaultMode: "ask",
      notifyWhenHidden: false,
      enterWhileStreaming: "steer",
      checkpointsEnabled: false,
      autoAllowReadOnlyShell: true,
      autoApproveWebSearch: true,
      webLocalFetch: "never",
      webAllowedDomains: [],
    }),
    isWorkspaceTrusted: () => true,
    workspaceFolders: () => [sandbox.cwd],
    homeDir: sandbox.home,
    workspaceStorage: new MemoryStore(),
    userStorage: new MemoryStore(),
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    ide,
  });
  const session = factory.create({ cwd: sandbox.cwd });
  const mirror = new Mirror(session);
  const r: Rig = { session, ide, mirror, sandbox };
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

function lastUserRow(session: ChatSession): UserRowVM | undefined {
  return session
    .snapshot()
    .rows.filter((row): row is UserRowVM => row.kind === "user")
    .at(-1);
}

async function settledRun(session: ChatSession): Promise<void> {
  await until("run settled", () => {
    const snap = session.snapshot();
    return snap.run.phase === "idle" && snap.rows.some((row) => row.kind === "assistant" && row.status === "stop");
  });
}

describe("attachments reach the model exactly as shown", () => {
  it("a selection chip is pasted under @path#Lx-Ly and the model receives exactly sentText", async () => {
    const r = await rig({ vision: false });
    const auth = path.join(r.sandbox.cwd, "src/auth.ts");
    r.ide.select(selectionOf(auth, 2, AUTH_TS.slice(1, 3)));
    await until("selection chip", () => r.session.snapshot().tray.length === 1);
    expect(r.session.snapshot().tray[0]).toMatchObject({ kind: "selection", state: "on", origin: "auto" });
    const add = await r.session.handleIntent({ kind: "attach.add", source: "file", path: "README.md" });
    expect(add.ok).toBe(true);

    server.enqueue([text("It returns null without a token.")]);
    const sent = await r.session.handleIntent({ kind: "send", text: "What does this do?", delivery: "auto" });
    expect(sent).toEqual({ ok: true, data: { disposition: "started" } });
    await settledRun(r.session);

    const expected = [
      "What does this do?",
      "",
      "@src/auth.ts#L2-L3",
      "```typescript",
      "  if (!token) return null;",
      "  return renew(token);",
      "```",
      "",
      "@README.md",
    ].join("\n");
    const row = await until("user row", () => lastUserRow(r.session));
    expect(row.sentText).toBe(expected);
    expect(row.text).toBe("What does this do?");
    expect(row.attachments.map((a) => `${a.kind}:${a.label}`)).toEqual(["selection:auth.ts:2-3", "file:README.md"]);
    const request = server.requests[0];
    if (!request) throw new Error("the model got no request");
    expect(lastUserText(request)).toBe(row.sentText);
    expect(r.session.snapshot().tray).toEqual([]);
    r.mirror.expectInSync();
  });

  it("an image attachment reaches the model as an image part when the model declares image input", async () => {
    const r = await rig({ vision: true });
    expect(r.session.snapshot().model?.vision).toBe(true);
    const added = await r.session.handleIntent({ kind: "attach.addImage", mime: "image/png", dataBase64: PNG });
    expect(added.ok).toBe(true);

    server.enqueue([text("A single pixel.")]);
    const sent = await r.session.handleIntent({ kind: "send", text: "What is in this image?", delivery: "auto" });
    expect(sent).toEqual({ ok: true, data: { disposition: "started" } });
    await settledRun(r.session);

    const request = server.requests[0];
    if (!request) throw new Error("the model got no request");
    const user = messagesByRole(request, "user").at(-1);
    const parts = Array.isArray(user?.content) ? (user.content as Array<Record<string, unknown>>) : [];
    const image = parts.find((part) => part.type === "image_url");
    expect(JSON.stringify(image)).toContain(PNG);
    expect(lastUserText(request)).toBe("What is in this image?");
    const row = await until("user row", () => lastUserRow(r.session));
    expect(row.sentText).toBe("What is in this image?");
    expect(row.attachments).toHaveLength(1);
    expect(row.attachments[0]).toMatchObject({ kind: "image", inline: true });
    expect(JSON.stringify(r.session.snapshot())).not.toContain(PNG.slice(0, 40));
    r.mirror.expectInSync();
  });
});
