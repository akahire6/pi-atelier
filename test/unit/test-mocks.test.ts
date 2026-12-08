// Unit tests of the remaining test doubles: the line splitter, the fake Pi process, the fake search APIs,
// the fake page server and the sandbox safety guard.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createInProcessFakePi,
  fake,
  fakeRuns,
  type InProcessFakePi,
  type SpawnedFakePi,
  spawnFakePi,
} from "../mocks/fake-pi";
import { ARTICLE_MARKER, type FakePages, type FakeSearch, startFakePages, startFakeSearch } from "../mocks/fake-search";
import { createLineSplitter, readLines, toJsonLine } from "../mocks/lines";
import { assertNotRealPiHome, createPiSandbox, isDevelopmentBuild, OFFLINE_PROXY_ENV } from "../mocks/pi-harness";

type Json = Record<string, unknown>;

describe("line splitter", () => {
  it("splits on LF only, drops one trailing CR, and keeps U+2028 / U+2029 inside a line", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    splitter.push('{"a":"x y z"}\n{"b":1}\r\n{"c"');
    splitter.push(":2}\n");
    expect(lines).toEqual(['{"a":"x y z"}', '{"b":1}', '{"c":2}']);
  });

  it("handles a multi-byte character split across chunks and flushes the tail on end()", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    const bytes = Buffer.from("日本語\ntail", "utf8");
    splitter.push(bytes.subarray(0, 4));
    splitter.push(bytes.subarray(4));
    expect(lines).toEqual(["日本語"]);
    splitter.end();
    expect(lines).toEqual(["日本語", "tail"]);
  });

  it("serializes records the way Pi does", () => {
    expect(toJsonLine({ type: "get_state", id: "1" })).toBe('{"type":"get_state","id":"1"}\n');
  });
});

/** Minimal JSONL client for the fake Pi tests. */
function client(streams: { stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream }) {
  const records: Json[] = [];
  const invalid: string[] = [];
  const waiters: Array<{ predicate: (record: Json) => boolean; resolve: (record: Json) => void }> = [];
  readLines(streams.stdout, (line) => {
    let record: Json;
    try {
      record = JSON.parse(line) as Json;
    } catch {
      invalid.push(line);
      return;
    }
    records.push(record);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(record)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(record);
      }
    }
  });
  const waitFor = (predicate: (record: Json) => boolean): Promise<Json> => {
    const existing = records.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(records)}`)), 3_000);
      waiters.push({
        predicate,
        resolve: (record) => {
          clearTimeout(timer);
          resolve(record);
        },
      });
    });
  };
  let nextId = 1;
  const send = (command: Json): Promise<Json> => {
    const id = `c${nextId++}`;
    streams.stdin.write(toJsonLine({ ...command, id }));
    return waitFor((record) => record.type === "response" && record.id === id);
  };
  return { records, invalid, waitFor, send, write: (line: string) => streams.stdin.write(line) };
}

describe("fake Pi (in process)", () => {
  let pi: InProcessFakePi | undefined;
  afterEach(() => {
    pi?.kill();
    pi = undefined;
  });

  it("answers the standard commands and rejects unknown ones like Pi does", async () => {
    pi = createInProcessFakePi({ state: { sessionName: "demo" }, commands: [{ name: "pia", source: "extension" }] });
    const c = client(pi);
    const state = await c.send({ type: "get_state" });
    expect(state).toMatchObject({
      command: "get_state",
      success: true,
      data: { isStreaming: false, sessionName: "demo", thinkingLevel: "off" },
    });
    expect(await c.send({ type: "get_messages" })).toMatchObject({ success: true, data: { messages: [] } });
    expect(await c.send({ type: "get_commands" })).toMatchObject({ data: { commands: [{ name: "pia" }] } });
    expect(await c.send({ type: "no_such_command" })).toMatchObject({
      success: false,
      error: "Unknown command: no_such_command",
    });
    c.write("not json\n");
    expect(await c.waitFor((record) => record.command === "parse")).toMatchObject({ success: false });
    expect(pi.received.map((command) => command.type)).toEqual([
      "get_state",
      "get_messages",
      "get_commands",
      "no_such_command",
    ]);
  });

  it("plays a scripted prompt as an event sequence in Pi's order", async () => {
    pi = createInProcessFakePi({ prompts: [{ actions: fakeRuns.text("hi", "Hello there!", { chunkSize: 5 }) }] });
    const c = client(pi);
    expect(await c.send({ type: "prompt", message: "hi" })).toMatchObject({
      success: true,
      data: { disposition: "started" },
    });
    await c.waitFor((record) => record.type === "agent_settled");
    const types = c.records.filter((record) => record.type !== "response").map((record) => record.type);
    expect(types[0]).toBe("agent_start");
    expect(types.at(-2)).toBe("agent_end");
    const deltas = c.records
      .filter((record) => record.type === "message_update")
      .map((record) => record.assistantMessageEvent as { type: string; delta?: string })
      .filter((event) => event.type === "text_delta")
      .map((event) => event.delta);
    expect(deltas.join("")).toBe("Hello there!");
    // A second prompt falls back to the default (empty) run.
    await c.send({ type: "prompt", message: "again" });
  });

  it("emits a dialog, waits for the answer, and reports it", async () => {
    pi = createInProcessFakePi({
      prompts: [
        {
          actions: fakeRuns.toolWithDialog({
            toolCallId: "call_1",
            toolName: "bash",
            args: { command: "ls" },
            dialog: { id: "ui-1", method: "select", title: "Allow?", options: ["Yes", "No"] },
            resultText: "ok",
            answer: "done",
          }),
        },
      ],
    });
    const c = client(pi);
    await c.send({ type: "prompt", message: "go" });
    const request = await c.waitFor((record) => record.type === "extension_ui_request");
    expect(request).toMatchObject({ id: "ui-1", method: "select", options: ["Yes", "No"] });
    // Order matches the real Pi: the tool has started before the dialog is shown, and nothing follows it yet.
    const before = c.records.map((record) => record.type);
    expect(before.indexOf("tool_execution_start")).toBeLessThan(before.indexOf("extension_ui_request"));
    expect(before).not.toContain("tool_execution_end");
    // Commands are still answered while the dialog is pending.
    expect(await c.send({ type: "get_state" })).toMatchObject({ data: { isStreaming: true } });

    c.write(toJsonLine({ type: "extension_ui_response", id: "ui-1", value: "Yes" }));
    expect(await c.waitFor((record) => record.type === "fake_ui_result")).toMatchObject({
      id: "ui-1",
      response: { value: "Yes" },
    });
    await c.waitFor((record) => record.type === "agent_settled");
    expect(c.records.map((record) => record.type)).toContain("tool_execution_end");
  });

  it("abort stops the running prompt, cancels its dialog and settles", async () => {
    pi = createInProcessFakePi({
      prompts: [
        {
          actions: [
            fake.emit({ type: "agent_start" }),
            fake.ui({ id: "ui-9", method: "confirm", title: "Sure?" }),
            fake.emit({ type: "never" }),
          ],
        },
      ],
    });
    const c = client(pi);
    await c.send({ type: "prompt", message: "go" });
    await c.waitFor((record) => record.type === "extension_ui_request");
    expect(await c.send({ type: "abort" })).toMatchObject({ success: true });
    await c.waitFor((record) => record.type === "agent_settled");
    expect(c.records.some((record) => record.type === "never")).toBe(false);
  });

  it("supports canned responses, missing responses, garbage and fire-and-forget UI records", async () => {
    pi = createInProcessFakePi({
      startup: [
        fake.ui({ id: "s1", method: "setStatus", statusKey: "pia", statusText: '{"t":"hello"}' }),
        fake.garbage("%%% not json %%%"),
      ],
      responses: {
        set_model: { success: false, error: "Model not found: x/y" },
        get_tree: { noResponse: true },
        get_state: [{ data: { n: 1 } }, { data: { n: 2 } }],
      },
    });
    const c = client(pi);
    expect(await c.waitFor((record) => record.method === "setStatus")).toMatchObject({ statusKey: "pia" });
    expect(await c.send({ type: "set_model", provider: "x", modelId: "y" })).toMatchObject({
      success: false,
      error: "Model not found: x/y",
    });
    expect(await c.send({ type: "get_state" })).toMatchObject({ data: { n: 1 } });
    expect(await c.send({ type: "get_state" })).toMatchObject({ data: { n: 2 } });
    expect(await c.send({ type: "get_state" })).toMatchObject({ data: { n: 2 } });
    pi.stdin.write(toJsonLine({ type: "get_tree", id: "silent" }));
    await c.send({ type: "get_messages" });
    expect(c.records.some((record) => record.id === "silent")).toBe(false);
    expect(c.invalid).toEqual(["%%% not json %%%"]);
  });

  it("exits with code 0 when stdin closes, and can crash on cue", async () => {
    pi = createInProcessFakePi();
    pi.stdin.end();
    expect(await pi.exited).toEqual({ code: 0, signal: null });

    const crashing = createInProcessFakePi({ prompts: [{ actions: [fake.stderr("boom\n"), fake.crash()] }] });
    let stderr = "";
    crashing.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const c = client(crashing);
    await c.send({ type: "prompt", message: "die" });
    expect(await crashing.exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(stderr).toContain("boom");
  });
});

describe("fake Pi (child process)", () => {
  let spawned: SpawnedFakePi | undefined;
  afterEach(async () => {
    await spawned?.cleanup();
    spawned = undefined;
  });

  const exitOf = (child: SpawnedFakePi["child"]) =>
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on("close", (code, signal) => resolve({ code, signal })),
    );

  it("runs as a real process, reports argv and exits cleanly when stdin closes", async () => {
    spawned = spawnFakePi({}, ["--mode", "rpc", "-e", "/some/bridge.mjs"]);
    const c = client(spawned.child);
    expect(await c.send({ type: "get_state" })).toMatchObject({ success: true });
    const info = (await c.send({ type: "__received" })).data as { received: Json[]; argv: string[] };
    expect(info.argv).toEqual(["--mode", "rpc", "-e", "/some/bridge.mjs"]);
    expect(info.received.map((command) => command.type)).toEqual(["get_state", "__received"]);
    const exit = exitOf(spawned.child);
    spawned.child.stdin.end();
    expect(await exit).toEqual({ code: 0, signal: null });
  });

  it("prints a version, can fail at startup, exit with a code, or die from a signal", async () => {
    spawned = spawnFakePi({ version: "1.7.0" }, ["--version"]);
    let out = "";
    spawned.child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    expect(await exitOf(spawned.child)).toEqual({ code: 0, signal: null });
    expect(out.trim()).toBe("1.7.0");
    await spawned.cleanup();

    spawned = spawnFakePi({ failStartup: { code: 1, stderr: "Failed to load extension\n" } });
    let err = "";
    spawned.child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    expect(await exitOf(spawned.child)).toEqual({ code: 1, signal: null });
    expect(err).toContain("Failed to load extension");
    await spawned.cleanup();

    spawned = spawnFakePi({ prompts: [{ actions: [fake.exit(3)] }] });
    let exit = exitOf(spawned.child);
    spawned.child.stdin.write(toJsonLine({ type: "prompt", id: "p", message: "x" }));
    expect(await exit).toEqual({ code: 3, signal: null });
    await spawned.cleanup();

    spawned = spawnFakePi({ prompts: [{ actions: [fake.crash()] }] });
    exit = exitOf(spawned.child);
    spawned.child.stdin.write(toJsonLine({ type: "prompt", id: "p", message: "x" }));
    // Windows has no signals: a process killed this way ends with exit code 1.
    expect(await exit).toEqual(
      process.platform === "win32" ? { code: 1, signal: null } : { code: null, signal: "SIGKILL" },
    );
  });

  it("can hang: alive but silent", async () => {
    spawned = spawnFakePi({ startup: [fake.hang()] });
    const c = client(spawned.child);
    spawned.child.stdin.write(toJsonLine({ type: "get_state", id: "x" }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(c.records).toEqual([]);
    expect(spawned.child.exitCode).toBeNull();
  });
});

describe("fake search APIs", () => {
  let search: FakeSearch | undefined;
  afterEach(async () => {
    await search?.close();
    search = undefined;
  });

  it("Brave: checks the token, returns web results and LLM context, and can rate-limit", async () => {
    search = await startFakeSearch({ apiKey: "k" });
    const url = `${search.braveBaseUrl}/res/v1/web/search?q=pi+agent&count=3`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { "X-Subscription-Token": "wrong" } })).status).toBe(401);

    const ok = await fetch(url, { headers: { "X-Subscription-Token": "k" } });
    const body = (await ok.json()) as {
      web: { results: Array<{ title: string; url: string; description: string; extra_snippets: string[] }> };
    };
    expect(body.web.results).toHaveLength(3);
    expect(body.web.results[0]).toMatchObject({
      title: "Result 1 for pi agent",
      description: "Snippet 1 about pi agent.",
    });
    expect(search.requests.at(-1)?.query).toEqual({ q: "pi agent", count: "3" });

    const context = await fetch(`${search.braveBaseUrl}/res/v1/llm/context?q=pi&maximum_number_of_tokens=2048`, {
      headers: { "X-Subscription-Token": "k" },
    });
    expect(((await context.json()) as { grounding: { generic: unknown[] } }).grounding.generic.length).toBeGreaterThan(
      0,
    );

    search.rateLimit(1);
    const limited = await fetch(url, { headers: { "X-Subscription-Token": "k" } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect((await fetch(url, { headers: { "X-Subscription-Token": "k" } })).status).toBe(200);

    expect(
      (await fetch(`${search.braveBaseUrl}/res/v1/web/search`, { headers: { "X-Subscription-Token": "k" } })).status,
    ).toBe(422);
  });

  it("returns fixed results when set, and injected failures", async () => {
    search = await startFakeSearch();
    search.setResults([{ title: "Only", url: "https://only.test/", description: "The only result." }]);
    const headers = { "X-Subscription-Token": "test-key" };
    const body = (await (await fetch(`${search.braveBaseUrl}/res/v1/web/search?q=x`, { headers })).json()) as {
      web: { results: unknown[] };
    };
    expect(body.web.results).toEqual([
      { type: "search_result", title: "Only", url: "https://only.test/", description: "The only result." },
    ]);
    search.failNext(1, 503);
    expect((await fetch(`${search.braveBaseUrl}/res/v1/web/search?q=x`, { headers })).status).toBe(503);
  });

  it("Tavily, Exa and SearXNG shapes", async () => {
    search = await startFakeSearch({ apiKey: "k", searxngJsonEnabled: false });
    const post = (url: string, headers: Record<string, string>, body: unknown) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    expect((await post(`${search.tavilyBaseUrl}/search`, {}, { query: "q" })).status).toBe(401);
    const tavily = (await (
      await post(`${search.tavilyBaseUrl}/search`, { Authorization: "Bearer k" }, { query: "q", max_results: 2 })
    ).json()) as {
      results: Array<{ content: string }>;
    };
    expect(tavily.results).toHaveLength(2);
    const extract = (await (
      await post(`${search.tavilyBaseUrl}/extract`, { Authorization: "Bearer k" }, { urls: ["https://a.test/"] })
    ).json()) as {
      results: Array<{ raw_content: string }>;
      failed_results: unknown[];
    };
    expect(extract.results[0]?.raw_content).toContain("https://a.test/");

    expect((await post(`${search.exaBaseUrl}/search`, { "x-api-key": "bad" }, { query: "q" })).status).toBe(401);
    const exa = (await (
      await post(`${search.exaBaseUrl}/search`, { "x-api-key": "k" }, { query: "q", numResults: 1 })
    ).json()) as {
      results: Array<{ highlights: string[] }>;
    };
    expect(exa.results[0]?.highlights[0]).toBe("Snippet 1 about q.");
    const contents = (await (
      await post(`${search.exaBaseUrl}/contents`, { "x-api-key": "k" }, { urls: ["https://a.test/"] })
    ).json()) as {
      statuses: Array<{ status: string }>;
    };
    expect(contents.statuses[0]?.status).toBe("success");

    // A default SearXNG install refuses format=json with 403.
    expect((await fetch(`${search.searxngBaseUrl}/search?q=x&format=json`)).status).toBe(403);
    search.options.searxngJsonEnabled = true;
    const searx = (await (await fetch(`${search.searxngBaseUrl}/search?q=x&format=json`)).json()) as {
      results: Array<{ content: string }>;
    };
    expect(searx.results[0]?.content).toBe("Snippet 1 about x.");
  });
});

describe("fake page server", () => {
  let pages: FakePages | undefined;
  afterEach(async () => {
    await pages?.close();
    pages = undefined;
  });

  it("serves the article, content types, statuses and custom pages", async () => {
    pages = await startFakePages();
    const article = await fetch(`${pages.url}/article`);
    expect(article.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await article.text()).toContain(ARTICLE_MARKER);
    expect((await fetch(`${pages.url}/pdf`)).headers.get("content-type")).toBe("application/pdf");
    expect((await fetch(`${pages.url}/plain`)).headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect((await fetch(`${pages.url}/status/403`)).status).toBe(403);
    expect((await fetch(`${pages.url}/nope`)).status).toBe(404);
    const long = await (await fetch(`${pages.url}/long?n=50`)).text();
    expect(long.split(ARTICLE_MARKER).length - 1).toBe(50);

    pages.setPage("/custom", { status: 418, headers: { "Content-Type": "text/plain" }, body: "teapot" });
    const custom = await fetch(`${pages.url}/custom`);
    expect(custom.status).toBe(418);
    expect(await custom.text()).toBe("teapot");
    expect(pages.requests.map((request) => request.path)).toContain("/custom");
  });

  it("serves Shift_JIS bytes that decode to the expected Japanese text", async () => {
    pages = await startFakePages();
    const bytes = new Uint8Array(await (await fetch(`${pages.url}/sjis`)).arrayBuffer());
    expect(new TextDecoder("shift_jis").decode(bytes)).toContain("日本語のページです。");
    expect(new TextDecoder("utf-8").decode(bytes)).not.toContain("日本語");
  });

  it("redirects: single hop, chain, loop and arbitrary target", async () => {
    pages = await startFakePages();
    const manual = (p: string) => fetch(`${pages?.url}${p}`, { redirect: "manual" });
    expect((await manual("/redirect")).headers.get("location")).toBe("/article");
    expect((await manual("/redirect-chain?n=2")).headers.get("location")).toBe("/redirect-chain?n=1");
    expect((await manual("/redirect-chain?n=1")).headers.get("location")).toBe("/article");
    expect((await manual("/redirect-loop")).headers.get("location")).toBe("/redirect-loop");
    expect(
      (await manual(`/redirect-to?url=${encodeURIComponent("http://169.254.169.254/latest")}`)).headers.get("location"),
    ).toBe("http://169.254.169.254/latest");
    expect(await (await fetch(`${pages.url}/redirect-chain?n=3`)).text()).toContain(ARTICLE_MARKER);
  });
});

describe("built extensions", () => {
  it("tells a development build (linked source map) from a production build", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-built-"));
    try {
      const dev = path.join(dir, "web.mjs");
      fs.writeFileSync(dev, `${"x".repeat(2000)}\n//# sourceMappingURL=web.mjs.map\n`);
      expect(isDevelopmentBuild(dev)).toBe(true);
      const prod = path.join(dir, "bridge.mjs");
      fs.writeFileSync(prod, "var a=1;export{a};\n");
      expect(isDevelopmentBuild(prod)).toBe(false);
      // Another file's map does not count.
      fs.writeFileSync(prod, "var a=1;\n//# sourceMappingURL=web.mjs.map\n");
      expect(isDevelopmentBuild(prod)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sandbox safety", () => {
  it("refuses the real Pi home and anything inside it", () => {
    const realPiHome = path.join(os.userInfo().homedir, ".pi");
    expect(() => assertNotRealPiHome(realPiHome)).toThrow(/refusing/);
    expect(() => assertNotRealPiHome(path.join(realPiHome, "agent"))).toThrow(/refusing/);
    expect(() => assertNotRealPiHome(path.join(realPiHome, "agent", "sessions", "x"))).toThrow(/refusing/);
    expect(() => assertNotRealPiHome(os.tmpdir())).not.toThrow();
    // A sibling directory that merely starts with the same name is fine.
    expect(() => assertNotRealPiHome(`${realPiHome}-backup`)).not.toThrow();
  });

  it("creates a hermetic sandbox: temp agent dir, workspace and HOME; no real-home variables; offline", () => {
    const sandbox = createPiSandbox({
      baseUrl: "http://127.0.0.1:1/v1",
      model: { contextWindow: 8192, reasoning: true },
      settings: { compaction: { enabled: false } },
      files: { "src/a.txt": "A" },
      env: { EXTRA: "1" },
    });
    try {
      expect(sandbox.agentDir.startsWith(path.join(os.userInfo().homedir, ".pi"))).toBe(false);
      expect(sandbox.env.PI_CODING_AGENT_DIR).toBe(sandbox.agentDir);
      expect(sandbox.env.HOME).toBe(sandbox.home);
      expect(sandbox.env.PI_OFFLINE).toBe("1");
      expect(sandbox.env.EXTRA).toBe("1");
      // Everything but localhost goes to a proxy that is not there (a real request would fail, not leak).
      expect(sandbox.env).toMatchObject(OFFLINE_PROXY_ENV);
      expect(sandbox.env.HTTPS_PROXY).toBe("http://127.0.0.1:9");
      expect(sandbox.env.NO_PROXY?.split(",")).toEqual(expect.arrayContaining(["127.0.0.1", "localhost"]));
      expect(sandbox.readFile("src/a.txt")).toBe("A");
      expect(() => sandbox.writeFile("../escape.txt", "x")).toThrow(/escapes/);
    } finally {
      sandbox.cleanup();
    }
  });
});
