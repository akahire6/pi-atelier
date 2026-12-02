// The Sessions view's index and its rename, against the REAL Pi (the pinned devDependency) and the scripted mock
// model. A real Pi writes a session into a temp agent dir; the index finds it by the header's cwd; rename starts
// a short-lived Pi on the file (`--session <file>`, `set_session_name`), and the new name reads back from the
// index. The session file is only ever appended to, by Pi. Nothing touches the real ~/.pi/agent.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiLauncherWith } from "../../src/host/pi/launcher";
import type { PiLauncher } from "../../src/host/ports";
import { type ChatSource, renameSession } from "../../src/host/views/sessionActions";
import { SessionIndex } from "../../src/host/views/sessionIndex";
import { resolveSessionLocation, sessionFolderName } from "../../src/host/views/sessionLocation";
import { noWatch } from "../../src/host/views/watch";
import { type MockOpenAIServer, startMockOpenAIServer, text } from "../mocks/openai-server";
import { assertNotRealPiHome, createPiSandbox, PiHarness, type PiSandbox, REPO_ROOT } from "../mocks/pi-harness";

const PI_BIN = path.join(REPO_ROOT, "node_modules/.bin/pi");
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const noChats: ChatSource = { sessions: () => [], record: () => undefined };

describe("session views with the real Pi", () => {
  let server: MockOpenAIServer;
  let sandbox: PiSandbox;
  let launcher: PiLauncher;
  let index: SessionIndex | undefined;

  beforeEach(async () => {
    server = await startMockOpenAIServer();
    sandbox = createPiSandbox({ baseUrl: server.baseUrl });
    assertNotRealPiHome(sandbox.agentDir, "agent dir");
    assertNotRealPiHome(sandbox.home, "home");
    launcher = createPiLauncherWith(
      { getSettings: () => ({ path: PI_BIN, extraArgs: [], env: {} }), logger: silentLogger, minimumVersion: "1.0.0" },
      {
        // The hermetic sandbox environment stands in for the extension host's; no login shell is consulted.
        processEnv: sandbox.env,
        homedir: sandbox.home,
        loadShellEnv: async () => undefined,
        knownDirs: async () => [],
      },
    );
  });

  afterEach(async () => {
    index?.dispose();
    index = undefined;
    await server.close();
    sandbox.cleanup();
  });

  /** Lets the real Pi write one session (a question and an answer) and returns its file. */
  async function writeSessionWithPi(question: string): Promise<string> {
    server.enqueue([text("Hello back.")]);
    const pi = await PiHarness.start({ sandbox, session: "persist" });
    try {
      await pi.promptAndSettle(question);
      const state = await pi.request<{ sessionFile?: string }>({ type: "get_state" });
      if (!state.sessionFile) throw new Error("Pi reported no session file");
      return state.sessionFile;
    } finally {
      await pi.dispose();
    }
  }

  function makeIndex(): SessionIndex {
    index = new SessionIndex({
      location: () =>
        resolveSessionLocation({
          agentDir: sandbox.agentDir,
          env: sandbox.env,
          homeDir: sandbox.home,
          baseDir: sandbox.cwd,
        }),
      projectCwds: () => [sandbox.cwd],
      logger: silentLogger,
      watch: noWatch,
    });
    return index;
  }

  it("finds Pi's session by its cwd, renames it through a short-lived Pi, and reads the name back", async () => {
    const file = await writeSessionWithPi("Where is the token refreshed?");
    expect(path.basename(path.dirname(file))).toBe(sessionFolderName(sandbox.cwd));

    const sessions = makeIndex();
    await sessions.refresh();
    const [before] = sessions.projectSessions();
    expect(before).toMatchObject({
      file,
      cwd: sandbox.cwd,
      firstMessage: "Where is the token refreshed?",
      version: 3,
    });
    expect(before?.name).toBeUndefined();
    expect(before?.messageCount).toBeGreaterThanOrEqual(2);
    const original = fs.readFileSync(file, "utf8");

    const outcome = await renameSession(
      { source: noChats, launcher, logger: silentLogger },
      { file, cwd: sandbox.cwd, name: "Token refresh\ninvestigation" },
    );
    expect(outcome).toEqual({ ok: true, via: "process" });

    await sessions.refresh();
    const [after] = sessions.projectSessions();
    expect(after?.name).toBe("Token refresh investigation");
    expect(after?.id).toBe(before?.id);
    expect(after?.firstMessage).toBe(before?.firstMessage);

    // Pi appended a session_info entry; nothing before it changed.
    const updated = fs.readFileSync(file, "utf8");
    expect(updated.startsWith(original)).toBe(true);
    const added = updated
      .slice(original.length)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; name?: string });
    expect(added.filter((record) => record.type === "session_info")).toEqual([
      expect.objectContaining({ type: "session_info", name: "Token refresh investigation" }),
    ]);
  });

  it("fails without writing when the session's folder no longer exists", async () => {
    const file = await writeSessionWithPi("Hello?");
    const original = fs.readFileSync(file, "utf8");
    // The short-lived Pi runs in the session's own cwd; a missing one fails before anything is written.
    const outcome = await renameSession(
      { source: noChats, launcher, logger: silentLogger },
      { file, cwd: path.join(sandbox.root, "gone"), name: "Never written" },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.via).toBe("process");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
});
