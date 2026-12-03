// Configuration follow-ups on the REAL chat session, the REAL launcher and bridge, and the REAL Pi
// (node_modules/.bin/pi) in a temp sandbox against the scripted model server. Run `node esbuild.mjs` first.
//
// Regressions from the correctness review (2026-12-02):
//   F4  a models.json change for the chat's current model (context window, image input) reaches the running chat:
//       `refreshModels` alone leaves Pi's session on the old model object, so the session selects it again.
//   F8  a config change that arrives while the user's `!command` runs waits for it to finish instead of
//       restarting Pi under it.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyBatch, type DeltaIssue } from "@shared/protocol/delta";
import type { SessionEntry } from "@shared/protocol/pi-rpc";
import type { ChatSnapshot, UserBashRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHostBridge } from "../../src/host/bridge";
import { createPiLauncherWith } from "../../src/host/pi";
import type {
  ChatSession,
  HostActions,
  HostNotice,
  KeyValueStore,
  Logger,
  PiConnection,
  PiLauncher,
  PiLaunchOptions,
  PiSettings,
} from "../../src/host/ports";
import { createChatSessionFactory } from "../../src/host/session";
import { type MockOpenAIServer, startMockOpenAIServer } from "../mocks/openai-server";
import {
  assertNotRealPiHome,
  builtExtension,
  createPiSandbox,
  mockModelsJson,
  type PiSandbox,
  piBinPath,
} from "../mocks/pi-harness";

const PI_BIN = piBinPath();

class TapLauncher implements PiLauncher {
  readonly launches: PiLaunchOptions[] = [];
  readonly connections: PiConnection[] = [];
  constructor(private readonly inner: PiLauncher) {}
  locate() {
    return this.inner.locate();
  }
  cliEnvironment() {
    return this.inner.cliEnvironment();
  }
  invalidate(): void {
    this.inner.invalidate();
  }
  async launch(options: PiLaunchOptions): Promise<PiConnection> {
    this.launches.push(options);
    const connection = await this.inner.launch(options);
    this.connections.push(connection);
    return connection;
  }
  get connection(): PiConnection {
    const last = this.connections.at(-1);
    if (!last) throw new Error("Pi was never launched");
    return last;
  }
}

class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

class QuietActions implements HostActions {
  async openFile() {}
  async openLink() {
    return true;
  }
  async copyToClipboard() {}
  async openDiff() {}
  async openSettings() {}
  showLogs() {}
  async openInTerminal() {}
  notifyNotice(_notice: HostNotice, _chatKey: string) {}
  async pickPiPath() {
    return false;
  }
  async openInstallGuide() {}
  async manageTrust() {}
}

/** The webview's side: every batch applied with the shared `applyBatch`. */
class Mirror {
  snapshot: ChatSnapshot;
  readonly issues: DeltaIssue[] = [];
  gaps = 0;
  constructor(private readonly session: ChatSession) {
    this.snapshot = session.snapshot();
    session.onBatch((batch) => {
      const result = applyBatch(this.snapshot, batch, (issue) => this.issues.push(issue));
      if (result.status === "gap") this.gaps += 1;
      this.snapshot = result.status === "gap" ? session.snapshot() : result.snapshot;
    });
    session.onSnapshotInvalidated(() => {
      this.snapshot = session.snapshot();
    });
  }
  expectInSync(): void {
    const host = this.session.snapshot();
    expect(this.issues).toEqual([]);
    expect(this.gaps).toBe(0);
    expect(this.snapshot).toEqual(host);
  }
}

interface Rig {
  session: ChatSession;
  mirror: Mirror;
  launcher: TapLauncher;
  sandbox: PiSandbox;
  logLines: string[];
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

async function rig(): Promise<Rig> {
  const sandbox = createPiSandbox({ baseUrl: server.baseUrl, model: { reasoning: true } });
  assertNotRealPiHome(sandbox.agentDir, "agent dir");
  assertNotRealPiHome(sandbox.home, "home");
  const logLines: string[] = [];
  const log =
    (level: string) =>
    (message: string, ...data: unknown[]) => {
      logLines.push(`${level} ${message}${data.length ? ` ${data.map((d) => String(d)).join(" ")}` : ""}`);
    };
  const logger: Logger = { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
  const settings: PiSettings = { path: PI_BIN, extraArgs: [], env: {} };
  const launcher = new TapLauncher(
    createPiLauncherWith(
      { getSettings: () => settings, logger, minimumVersion: "1.0.2" },
      {
        processEnv: sandbox.env,
        homedir: sandbox.home,
        loadShellEnv: async () => undefined,
        knownDirs: async () => [],
      },
    ),
  );
  const factory = createChatSessionFactory({
    launcher,
    createBridge: createHostBridge,
    actions: new QuietActions(),
    logger,
    getExtensionPaths: () => [bridgePath],
    getConfig: () => ({
      defaultMode: "ask",
      notifyWhenHidden: false,
      enterWhileStreaming: "steer",
      checkpointsEnabled: true,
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
  });
  const session = factory.create({ cwd: sandbox.cwd });
  const mirror = new Mirror(session);
  const r: Rig = { session, mirror, launcher, sandbox, logLines };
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

/** The session's queued work (reconciliation, config follow-ups) has run. */
function settledWork(session: ChatSession): Promise<void> {
  return (session as unknown as { settled(): Promise<void> }).settled();
}

async function modelChanges(connection: PiConnection): Promise<number> {
  const { entries } = await connection.request("get_entries", {});
  return entries.filter((entry: SessionEntry) => entry.type === "model_change").length;
}

describe("config follow-ups with the real Pi", () => {
  it("F4: a changed definition of the current model reaches the running chat", async () => {
    const r = await rig();
    expect(r.session.snapshot().model).toMatchObject({ provider: "mock", id: "mock-model", contextWindow: 32_768 });
    expect(r.session.snapshot().model?.vision).toBe(false);

    // Unchanged models.json: no re-selection (no model_change entry).
    const before = await modelChanges(r.launcher.connection);
    r.session.applyConfigChange("refresh-models");
    await settledWork(r.session);
    expect(await modelChanges(r.launcher.connection)).toBe(before);

    const models = mockModelsJson(server.baseUrl, { reasoning: true, contextWindow: 65_536, input: ["text", "image"] });
    fs.writeFileSync(path.join(r.sandbox.agentDir, "models.json"), `${JSON.stringify(models, null, 2)}\n`);
    r.session.applyConfigChange("refresh-models");
    const model = await until("the new model definition", () => {
      const current = r.session.snapshot().model;
      return current?.contextWindow === 65_536 ? current : undefined;
    });
    expect(model).toMatchObject({ provider: "mock", id: "mock-model", vision: true });
    // Pi itself uses the new definition now.
    const state = await r.launcher.connection.request("get_state", {});
    expect(state.model).toMatchObject({ contextWindow: 65_536, input: ["text", "image"] });
    expect(r.launcher.launches).toHaveLength(1);
    expect(r.logLines.filter((line) => line.startsWith("warn applying a configuration change failed"))).toEqual([]);
    r.mirror.expectInSync();
  });

  it("F8: a restart requested while a !command runs waits for the command to finish", async () => {
    const r = await rig();
    const pending = r.session.handleIntent({
      kind: "bash",
      command: "for i in 1 2 3 4 5; do echo tick$i; sleep 0.3; done; echo bash-done",
      excludeFromContext: false,
    });
    await until("the command to print", () => {
      const row = r.session.snapshot().rows.find((x): x is UserBashRowVM => x.kind === "userBash");
      return row?.running && row.tail?.includes("tick1");
    });
    r.session.applyConfigChange("restart-session");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.launcher.launches).toHaveLength(1);

    expect(await pending).toEqual({ ok: true, data: null });
    const row = r.session.snapshot().rows.find((x): x is UserBashRowVM => x.kind === "userBash");
    expect(row).toMatchObject({ running: false, exitCode: 0 });
    expect(row?.cancelled).toBeUndefined();
    const body = row?.body && "inline" in row.body ? row.body.inline.map((b) => (b.t === "text" ? b.text : "")) : [];
    expect(body.join("")).toContain("bash-done");

    // Then the restart happens.
    await until("the restart", () => r.launcher.launches.length === 2 && r.session.snapshot().link.state === "ready");
    r.mirror.expectInSync();
  });
});
