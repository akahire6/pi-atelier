// End-to-end test of the bundled web tools: the REAL Pi (pinned devDependency) loads dist/pi-extensions/web.mjs,
// the scripted mock model calls web_search, then web_fetch, then `bash` (its own environment and Pi's original
// environment block), and the fake search API / page server stand in for the network. The key reaches Pi the way
// the host hands it over: in the one-time secrets file (src/host/pi/secretsFile.ts). Run `node esbuild.mjs` first.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateTokens, webFetchBudgetTokens, webSearchBudgetTokens } from "@shared/budget";
import { untrustedContentHeader, WEB_CONFIG_ENV, webErrorText } from "@shared/web";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSecretsHandoff, SECRETS_FILE_ENV, type SecretsHandoff } from "../../src/host/pi/secretsFile";
import { ARTICLE_MARKER, type FakePages, type FakeSearch, startFakePages, startFakeSearch } from "../mocks/fake-search";
import {
  type MockOpenAIServer,
  type RecordedRequest,
  startMockOpenAIServer,
  text,
  toolCall,
  toolNames,
  toolResults,
} from "../mocks/openai-server";
import { builtExtension, PiHarness } from "../mocks/pi-harness";
import { envAndParentEnvCommand, PARENT_ENV_MARKER } from "./parentEnv";

const KEY = "pia-e2e-brave-key-7f3a9c51";
const WINDOW = 32_768;

let server: MockOpenAIServer;
let search: FakeSearch;
let pages: FakePages;
let pi: PiHarness | undefined;
const tempDirs: string[] = [];
const handoffs: SecretsHandoff[] = [];
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

beforeEach(async () => {
  server = await startMockOpenAIServer();
  pages = await startFakePages();
  search = await startFakeSearch({ apiKey: KEY, resultBaseUrl: pages.url });
});

afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await Promise.all([server.close(), search.close(), pages.close()]);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const handoff of handoffs.splice(0)) handoff.disposeAll();
});

/** The launch environment the host builds: the key goes into a one-time secrets file, the settings stay. */
async function webEnv(config: Record<string, unknown> = {}): Promise<Record<string, string>> {
  const handoff = createSecretsHandoff({ logger: quiet });
  handoffs.push(handoff);
  const launch = await handoff.handOff({
    PIA_BRAVE_API_KEY: KEY,
    [WEB_CONFIG_ENV]: JSON.stringify({
      provider: "brave",
      braveMode: "web",
      allowLocalFetch: "always",
      endpoints: { brave: search.braveBaseUrl },
      ...config,
    }),
  });
  return launch.env;
}

function resultOf(request: RecordedRequest, id: string): string {
  const found = toolResults(request).find((r) => r.toolCallId === id);
  if (!found) throw new Error(`no tool result for ${id}`);
  return found.text;
}

function tempExtension(name: string, source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-web-"));
  tempDirs.push(dir);
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, source);
  return file;
}

describe("web tools in a real Pi", () => {
  it("searches, fetches within budget, and never shows the key to bash, not even in Pi's environment block", async () => {
    const outputs: Record<string, string> = {};
    const article = `${pages.url}/long?n=300`;
    const shell = envAndParentEnvCommand();
    server.enqueue(
      [toolCall("web_search", { query: "quick brown fox", count: 3 }, { id: "call_search" })],
      (request) => {
        outputs.search = resultOf(request, "call_search");
        return [toolCall("web_fetch", { url: article }, { id: "call_fetch" })];
      },
      (request) => {
        outputs.fetch = resultOf(request, "call_fetch");
        return [toolCall("bash", { command: shell.command }, { id: "call_env" })];
      },
      (request) => {
        outputs.env = resultOf(request, "call_env");
        return [text("done")];
      },
    );
    const env = await webEnv();
    expect(JSON.stringify(env)).not.toContain(KEY);
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      model: { contextWindow: WINDOW },
      extensions: [builtExtension("web")],
      env,
    });
    // The extension read the file at load and deleted it.
    expect(fs.existsSync(env[SECRETS_FILE_ENV] as string)).toBe(false);

    const outcome = await pi.promptAndSettle("Look up the quick brown fox").finally(() => shell.cleanup());
    expect(outcome.text).toContain("done");

    // Both tools were declared to the model.
    const first = server.requests[0] as RecordedRequest;
    expect(toolNames(first)).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    // The search went to the provider with the key, and its result reached the model framed as untrusted.
    expect(search.requests[0]?.headers["x-subscription-token"]).toBe(KEY);
    expect(search.requests[0]?.query).toMatchObject({ q: "quick brown fox", count: "3" });
    const searchText = outputs.search ?? "";
    expect(searchText.split("\n")[0]).toBe(untrustedContentHeader("Brave search"));
    expect(searchText).toContain(`${pages.url}/article?i=1`);
    expect(estimateTokens(searchText)).toBeLessThanOrEqual(webSearchBudgetTokens(WINDOW));

    // The page was extracted (lazy web-extract.mjs), paged and kept within the fetch budget.
    const fetchText = outputs.fetch ?? "";
    const lines = fetchText.split("\n");
    expect(lines[0]).toBe(untrustedContentHeader(new URL(pages.url).host));
    expect(lines[1]).toMatch(/^Page 1\/\d+\. Next: web_fetch\(url, page=2\)$/);
    expect(fetchText).toContain(ARTICLE_MARKER);
    expect(fetchText).not.toContain("<p>");
    expect(estimateTokens(fetchText)).toBeLessThanOrEqual(webFetchBudgetTokens(WINDOW, 0));

    // `bash` sees the environment, but none of the host's PIA_* variables and not the key; Pi's original
    // environment block (which `delete process.env.X` cannot change) has the file's path at most, never the key.
    const [own = "", parent = ""] = (outputs.env ?? "").split(PARENT_ENV_MARKER);
    expect(own).toMatch(/^PATH=/m);
    expect(own).not.toContain("PIA_");
    expect(own).not.toContain(KEY);
    expect(parent).toContain("PI_CODING_AGENT_DIR="); // it really is Pi's environment block
    expect(parent).not.toContain(KEY);
    expect(parent).not.toContain("PIA_BRAVE_API_KEY");

    expect(pi.records.filter((r) => r.type === "extension_error")).toEqual([]);
  });

  it("extracts in a worker (a page nested 50,000 deep answers quickly) and names a cross-origin redirect", async () => {
    pages.setPage("/deep", {
      headers: { "content-type": "text/html" },
      body: `<html><body>${"<div>".repeat(50_000)}deep marker${"</div>".repeat(50_000)}</body></html>`,
    });
    const outputs: Record<string, string> = {};
    server.enqueue(
      [toolCall("web_fetch", { url: `${pages.url}/deep` }, { id: "call_deep" })],
      (request) => {
        outputs.deep = resultOf(request, "call_deep");
        const away = `${pages.url}/redirect-to?url=${encodeURIComponent("https://elsewhere.invalid/next")}`;
        return [toolCall("web_fetch", { url: away }, { id: "call_away" })];
      },
      (request) => {
        outputs.away = resultOf(request, "call_away");
        return [text("done")];
      },
    );
    pi = await PiHarness.start({ baseUrl: server.baseUrl, extensions: [builtExtension("web")], env: await webEnv() });
    const started = Date.now();
    await pi.promptAndSettle("Fetch them");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(outputs.deep).toContain("deep marker");
    expect(outputs.away).toContain("Redirected to another site: https://elsewhere.invalid/next");
    expect(outputs.away).toContain("Not followed. To read it, call web_fetch with that URL.");
    expect(pi.records.filter((r) => r.type === "extension_error")).toEqual([]);
  });

  it("blocks loopback pages with the default allowLocalFetch", async () => {
    let fetched = "";
    server.enqueue([toolCall("web_fetch", { url: `${pages.url}/article` }, { id: "call_local" })], (request) => {
      fetched = resultOf(request, "call_local");
      return [text("ok")];
    });
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [builtExtension("web")],
      env: await webEnv({ allowLocalFetch: "never" }),
    });
    await pi.promptAndSettle("Fetch it");
    expect(fetched).toBe(webErrorText("blocked-private"));
    expect(pages.requests).toHaveLength(0);
  });

  it("leaves a tool name alone when another extension already registered it", async () => {
    const other = tempExtension(
      "other-search",
      `export default function (pi) {
         pi.registerTool({
           name: "web_search", label: "other", description: "Someone else's search",
           parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
           async execute() { return { content: [{ type: "text", text: "other search ran" }], details: undefined }; },
         });
       }`,
    );
    let answer = "";
    server.enqueue([toolCall("web_search", { query: "x" }, { id: "call_other" })], (request) => {
      answer = resultOf(request, "call_other");
      return [text("ok")];
    });
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [builtExtension("web"), other],
      env: await webEnv(),
    });
    await pi.promptAndSettle("Search");

    expect(answer).toBe("other search ran");
    expect(search.requests).toHaveLength(0);
    const tools = (server.requests[0] as RecordedRequest).tools ?? [];
    expect(tools.find((t) => t.function?.name === "web_search")?.function?.description).toBe("Someone else's search");
    expect(toolNames(server.requests[0] as RecordedRequest)).toContain("web_fetch");
    expect(pi.records.filter((r) => r.type === "extension_error")).toEqual([]);
    expect(pi.stderr).not.toContain("conflicts with");
  });

  it("registers nothing when the host disabled the web tools", async () => {
    server.enqueue([text("hi")]);
    pi = await PiHarness.start({
      baseUrl: server.baseUrl,
      extensions: [builtExtension("web")],
      env: await webEnv({ enabled: false }),
    });
    await pi.promptAndSettle("Hello");
    const names = toolNames(server.requests[0] as RecordedRequest);
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("web_fetch");
  });
});
