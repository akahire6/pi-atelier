// End-to-end: the bridge token and a web key reach the REAL Pi (pinned devDependency) the way the host hands them
// over — in the one-time secrets file (src/host/pi/secretsFile.ts) — and nothing the agent runs can read them: not
// its own environment (`env`) and not Pi's original environment block (`ps eww $PPID` on macOS,
// `/proc/$PPID/environ` on Linux), which `delete process.env.X` cannot change. Run `node esbuild.mjs` first.
import fs from "node:fs";
import { encodeGateReply, isBridgeDialog, isBridgeStatus, parseGate, parseStatus } from "@shared/protocol/bridge";
import { WEB_CONFIG_ENV } from "@shared/web";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSecretsHandoff, SECRETS_FILE_ENV, type SecretsHandoff } from "../../src/host/pi/secretsFile";
import { type FakeSearch, startFakeSearch } from "../mocks/fake-search";
import {
  type MockOpenAIServer,
  type RecordedRequest,
  startMockOpenAIServer,
  text,
  toolCall,
  toolResults,
} from "../mocks/openai-server";
import { builtExtension, PiHarness, type PiRecord, type UiRequest } from "../mocks/pi-harness";
import { envAndParentEnvCommand, PARENT_ENV_MARKER } from "./parentEnv";

const TOKEN = "pia-e2e-file-token-0123456789abcdef";
const KEY = "pia-e2e-brave-key-from-file-5b1d";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

let server: MockOpenAIServer;
let search: FakeSearch;
let handoff: SecretsHandoff;
let pi: PiHarness | undefined;

beforeEach(async () => {
  server = await startMockOpenAIServer();
  search = await startFakeSearch({ apiKey: KEY, resultBaseUrl: "https://pages.example" });
  handoff = createSecretsHandoff({ logger: quiet });
});

afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await Promise.all([server.close(), search.close()]);
  handoff.disposeAll();
});

/** Allows every bridge gate, the way the host answers when the user clicks Allow. */
function allowGates(request: UiRequest) {
  if (!isBridgeDialog(request)) return undefined;
  const gate = parseGate(String(request.title), request.placeholder as string | undefined, TOKEN);
  if (!gate.ok) return undefined; // a gate that does not carry our token is left unanswered
  return { value: encodeGateReply({ t: "gateReply", d: "allow" }, TOKEN) };
}

function helloWithToken(record: PiRecord): boolean {
  if (record.type !== "extension_ui_request") return false;
  if (!isBridgeStatus({ method: record.method, statusKey: record.statusKey })) return false;
  const parsed = parseStatus(record.statusText as string | undefined, TOKEN);
  return parsed.ok && parsed.value.t === "hello";
}

describe("secrets handed to a real Pi", () => {
  it("reach the bridge and the web tools, and never the agent's commands", async () => {
    let shell = "";
    const dump = envAndParentEnvCommand();
    server.enqueue(
      [toolCall("web_search", { query: "quick brown fox", count: 2 }, { id: "call_search" })],
      [toolCall("bash", { command: dump.command }, { id: "call_env" })],
      (request: RecordedRequest) => {
        shell = toolResults(request).find((r) => r.toolCallId === "call_env")?.text ?? "";
        return [text("done")];
      },
    );
    const launch = await handoff.handOff({
      PIA_BRIDGE_TOKEN: TOKEN,
      PIA_BRAVE_API_KEY: KEY,
      [WEB_CONFIG_ENV]: JSON.stringify({ provider: "brave", endpoints: { brave: search.braveBaseUrl } }),
    });
    const file = launch.env[SECRETS_FILE_ENV] as string;
    expect(JSON.stringify(launch.env)).not.toContain(TOKEN);
    expect(JSON.stringify(launch.env)).not.toContain(KEY);

    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [builtExtension("bridge"), builtExtension("web")],
      env: launch.env,
      onUiRequest: allowGates,
    });
    // Pi answered get_state: the extensions have loaded, read the file and deleted it.
    expect(fs.existsSync(file)).toBe(false);
    launch.dispose();
    // The bridge got the token from the file: its hello is signed with it.
    await pi.waitFor(helloWithToken);

    await pi.promptAndSettle("Search, then show the environment").finally(() => dump.cleanup());
    // The web tool got the key from the file.
    expect(search.requests[0]?.headers["x-subscription-token"]).toBe(KEY);

    const [own = "", parent = ""] = shell.split(PARENT_ENV_MARKER);
    expect(own).toContain("PI_CODING_AGENT_DIR=");
    expect(parent).toContain("PI_CODING_AGENT_DIR="); // it really is Pi's environment block
    for (const text of [own, parent]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("PIA_BRIDGE_TOKEN");
      expect(text).not.toContain("PIA_BRAVE_API_KEY");
    }
    expect(pi.records.filter((r) => r.type === "extension_error")).toEqual([]);
  });
});

describe("PIA_PROJECT_TRUST (audit B-5)", () => {
  const files = { ".pi/prompts/projprompt.md": "---\ndescription: project prompt\n---\nHello from the project\n" };

  it("the host's empty value in the file wins over any value in Pi's environment", async () => {
    // What the chat session hands over: the token, and PIA_PROJECT_TRUST decided by the host (empty: ask).
    const launch = await handoff.handOff({ PIA_BRIDGE_TOKEN: TOKEN, PIA_PROJECT_TRUST: "" });
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [builtExtension("bridge")],
      files,
      // A value from any other layer — even one above the launch layer — must not decide.
      env: { ...launch.env, PIA_PROJECT_TRUST: "yes:remember" },
    });
    launch.dispose();
    const commands = await pi.request<{ commands: Array<{ name: string }> }>({ type: "get_commands" });
    expect(commands.commands.some((c) => c.name === "projprompt")).toBe(false);
    expect(fs.existsSync(`${pi.sandbox.agentDir}/trust.json`)).toBe(false);
  });
});
