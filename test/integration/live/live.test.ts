// Live smoke test: one chat in an editor tab, driven through the main features against a REAL model.
//
// A real model does not follow a script, so the checks are of two kinds: hard ones about what the extension
// must do whatever the model says (an edit waits for approval and is applied only after it, a denial's feedback
// is what the model receives, a rewind restores the file, plan mode writes nothing…) and soft ones about what a
// capable model should do, which only add a note to the report.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ApprovalVM, ChatSnapshot, UserRowVM } from "@shared/protocol/viewmodel";
import * as vscode from "vscode";
import type { ChatSession } from "../../../src/host/ports";
import { candidateEndpoints, detectEndpoints } from "../../../src/host/services/models/detect";
import { proposeAddModels } from "../../../src/host/services/models/generate";
import { bodyText, type ChatFrame, type DevTools, devtools, isCspViolation, targetLog, watchCsp } from "../devtools";
import { api, run, sleep, until } from "../env";
import {
  answerText,
  assistantRows,
  intent,
  JAPANESE,
  LIVE,
  readKey,
  record,
  report,
  resultText,
  type ScenarioReport,
  scenario,
  settle,
  shotPath,
  toolCalls,
  turn,
} from "./driver";

const FIXTURE: Record<string, string> = {
  "calc.js": [
    "// Small arithmetic helpers.",
    "export function add(a, b) {",
    "  return a - b;",
    "}",
    "",
    "export function multiply(a, b) {",
    "  return a * b;",
    "}",
    "",
  ].join("\n"),
  "calc.test.js": [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'import { add, multiply } from "./calc.js";',
    "",
    'test("add", () => assert.equal(add(2, 3), 5));',
    'test("multiply", () => assert.equal(multiply(2, 3), 6));',
    "",
  ].join("\n"),
  "package.json": `${JSON.stringify({ name: "live-fixture", private: true, type: "module" }, null, 2)}\n`,
  "README.md": "# Live fixture\n\nA tiny project used by the Pi Atelier live test.\n",
};

const PROMPTS = {
  hello: "あなたは何ができますか？日本語で3行以内で答えてください。",
  fix: "calc.js の add 関数にバグがあります。calc.js を読んでから、edit ツールで修正してください。テストは実行しないでください。",
  readme: "README.md の末尾に「## 使い方」という見出しと1行の説明を追加してください。",
  readmeFeedback: "README.md は変更しないでください。代わりに USAGE.md という新しいファイルに書いてください。",
  test: "`node --test` を実行して、テスト結果を日本語で短く報告してください。",
  plan: "calc.js に subtract(a, b) と divide(a, b) を追加する計画を立ててください。divide は 0 で割ったときに Error を投げること。",
  web: "Web 検索で Visual Studio Code の最新の安定版のバージョン番号を調べて、出典の URL と一緒に日本語で短く答えてください。",
  mcp: "MCP の notes サーバーの lookup_note ツールで、キー greeting のノートを読んで、その内容をそのまま教えてください。",
  image: "この画像に何が描かれていますか？日本語の一文で答えてください。",
  count: "1から400までの数字を、1行に1つずつ、省略せずに書いてください。",
  short: "1から20までの数字をカンマ区切りで1行に書いてください。",
  followUp: "最後に「おわり」とだけ書いてください。",
  afterCompact: "ここまでの会話で、私が修正を頼んだファイルの名前を1つ答えてください。",
};

function sha(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function screenshot(tools: DevTools, entry: ScenarioReport, name: string): Promise<void> {
  const file = shotPath(name);
  if (!file) return;
  try {
    await tools.page.screenshot({ path: file });
    entry.screenshots.push(file);
  } catch (err) {
    entry.notes.push(`screenshot ${name} failed: ${(err as Error).message}`);
  }
}

/** Answers workbench dialogs (custom dialog style) while `work` runs: records their text and presses Escape. */
async function withDialogWatch<T>(tools: DevTools, entry: ScenarioReport, work: () => Promise<T>): Promise<T> {
  let done = false;
  const watcher = (async () => {
    while (!done) {
      const text = await tools.page
        .evaluate(() => document.querySelector(".monaco-dialog-box")?.textContent ?? null)
        .catch(() => null);
      if (text) {
        entry.notes.push(`a dialog appeared: ${text.slice(0, 300)}`);
        await tools.page.keyboard.press("Escape");
      }
      await sleep(300);
    }
  })();
  try {
    return await work();
  } finally {
    done = true;
    await watcher;
  }
}

export function liveSuite(): void {
  describe("live model", () => {
    let tools: DevTools;
    let chat: ChatSession;
    let frame: ChatFrame;
    let slot = "";
    let modelId = "";
    let fixUserRow: UserRowVM | undefined;
    const workspace = () => run().workspace;
    const file = (name: string) => path.join(workspace(), name);
    const read = (name: string) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : undefined);

    /** Set once a chat is open on the live model; without it the scenarios have nothing to talk to. */
    let ready = false;

    /** Runs `body` as one report entry: its error is recorded, then rethrown. A skip is reported as one. */
    const step = (name: string, body: (entry: ScenarioReport) => Promise<void>, needsChat = true) =>
      async function (this: Mocha.Context) {
        const entry = scenario(name);
        if (needsChat && !ready) {
          entry.notes.push("skipped: no chat on the live model (see setup / open)");
          this.skip();
        }
        const started = Date.now();
        try {
          await body.call(this, entry);
          entry.ok = true;
        } catch (err) {
          if ((err as Error)?.constructor?.name === "Pending") throw err; // this.skip()
          entry.ok = false;
          entry.error = (err as Error).stack ?? String(err);
          await screenshot(tools, entry, `${report.scenarios.length}-failed.png`);
          throw err;
        } finally {
          entry.durationMs ??= Date.now() - started;
        }
      };

    before(async () => {
      tools = await devtools();
      for (const [name, text] of Object.entries(FIXTURE)) fs.writeFileSync(file(name), text);
    });

    it(
      "detects the server with the extension's own code and writes the models.json entry it proposes",
      step(
        "setup",
        async (entry) => {
          const key = readKey(LIVE.keyFile);
          const targets = candidateEndpoints({ userEndpoints: [LIVE.url], includeDefaults: false });
          const [endpoint] = await detectEndpoints(targets, {
            ...(key ? { apiKeyFor: () => key, hasKey: () => true } : {}),
            requestTimeoutMs: 10_000,
            stageTimeoutMs: 20_000,
          });
          assert.ok(endpoint, "no endpoint");
          assert.equal(endpoint.status, "ok", `detection: ${JSON.stringify(endpoint)}`);
          const model = endpoint.models.find((candidate) => candidate.loaded !== false) ?? endpoint.models[0];
          assert.ok(model, "the server lists no model");
          modelId = model.id;
          report.server = {
            origin: endpoint.origin,
            kind: endpoint.kind,
            router: endpoint.router,
            model,
            warnings: endpoint.warnings,
          };

          const modelsPath = path.join(run().agentDir, "models.json");
          const proposal = proposeAddModels({
            file: { path: modelsPath, exists: false, text: "", hash: null },
            kind: endpoint.kind ?? "generic",
            origin: endpoint.origin,
            models: [model],
            ...(LIVE.keyFile ? { apiKeyRef: `!cat '${LIVE.keyFile.replaceAll("'", "'\\''")}'` } : {}),
          });
          assert.ok(proposal.proposal, `no proposal: ${JSON.stringify(proposal)}`);
          fs.writeFileSync(modelsPath, proposal.proposal.after);
          const generated = JSON.parse(proposal.proposal.after) as { providers: Record<string, { models: unknown[] }> };
          report.server.generatedEntry = generated.providers[proposal.providerId]?.models[0];
          fs.writeFileSync(
            path.join(run().agentDir, "settings.json"),
            `${JSON.stringify(
              {
                defaultProvider: proposal.providerId,
                defaultModel: model.id,
                defaultThinkingLevel: "medium",
                // Pi keeps the last 20k tokens whole by default: the compaction scenario needs less than that.
                compaction: { keepRecentTokens: 2_000 },
              },
              null,
              2,
            )}\n`,
          );
          entry.notes.push(
            `provider ${proposal.providerId}, model ${model.id}, reasoning ${JSON.stringify(model.reasoning)}`,
          );
          assert.ok(!fs.readFileSync(modelsPath, "utf8").includes(key ?? "\u0000"), "the key itself was written");
        },
        false,
      ),
    );

    it(
      "opens a chat tab on the live model",
      step(
        "open",
        async function (this: Mocha.Context, entry) {
          if (modelId === "") {
            entry.notes.push("skipped: the server was not set up");
            this.skip();
          }
          const testApi = await api();
          const existing = new Set(testApi.surfaces().map((surface) => surface.slot));
          await vscode.commands.executeCommand("piAtelier.openInEditor");
          const surface = await until("the chat tab", () =>
            testApi
              .surfaces()
              .find((candidate) => candidate.kind === "panel" && !existing.has(candidate.slot) && candidate.ready),
          );
          slot = surface.slot;
          chat = await until("the chat session", async () => (await api()).session(slot));
          const link = await until(
            "Pi to start",
            () => {
              const state = chat.snapshot().link;
              return state.state !== "starting" && state.state !== "cold" && state;
            },
            { timeoutMs: 60_000 },
          );
          assert.equal(link.state, "ready", JSON.stringify(link));
          const snapshot = chat.snapshot();
          assert.equal(snapshot.model?.id, modelId, `model: ${JSON.stringify(snapshot.model)}`);
          assert.equal(snapshot.onboarding, undefined, `onboarding: ${JSON.stringify(snapshot.onboarding)}`);
          assert.equal(snapshot.mode, "ask");
          entry.notes.push(`Pi ${link.piVersion}, context window ${snapshot.model?.contextWindow}`);
          // Room for the chat: no sidebar or panel next to the tab.
          await vscode.commands.executeCommand("workbench.action.closeSidebar");
          await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
          await vscode.commands.executeCommand("workbench.action.closePanel");
          frame = await until("the chat tab's frame", async () =>
            (await tools.chatFrames()).find((candidate) => candidate.location === "editor"),
          );
          await watchCsp(frame.frame);
          ready = true;
        },
        false,
      ),
    );

    it(
      "answers in Japanese, with the thinking shown separately, and the webview renders it",
      step("answer", async (entry) => {
        const result = await turn(chat, PROMPTS.hello);
        record(entry, result);
        const last = assistantRows(result.rows).at(-1);
        assert.equal(last?.status, "stop", `status ${last?.status} ${last?.error ?? ""}`);
        const answer = answerText(result.rows);
        assert.match(answer, JAPANESE, `no Japanese in: ${answer}`);
        if (!entry.thinking) entry.notes.push("no thinking block (thinking level medium)");
        assert.ok((entry.usage?.output ?? 0) > 0, "no usage reported");
        assert.ok(result.snapshot.run.tokPerSec, "no generation speed");
        const sample = answer.match(/[぀-ヿ一-鿿]{4,}/)?.[0] ?? answer.slice(0, 8);
        await until("the answer in the webview", async () => (await bodyText(frame.frame)).includes(sample), {
          timeoutMs: 15_000,
        });
        await screenshot(tools, entry, "01-answer.png");
      }),
    );

    it(
      "reads without asking, holds the edit in the approval dock until allowed, then records a checkpoint",
      step("edit", async (entry) => {
        const original = read("calc.js") ?? "";
        let seenBeforeApproval: string | undefined;
        const result = await turn(chat, PROMPTS.fix, {
          onApproval: async (approval: ApprovalVM) => {
            if ((approval.kind === "edit" || approval.kind === "write") && approval.title.includes("calc.js")) {
              seenBeforeApproval = read("calc.js");
              assert.ok(approval.diff && approval.diff.hunks.length > 0, "the edit approval has no diff");
              await until("the dock in the webview", async () => (await bodyText(frame.frame)).includes("calc.js"));
              await sleep(500);
              await screenshot(tools, entry, "02-edit-approval.png");
              return { decision: "allow" };
            }
            return { decision: "deny", feedback: "テストは実行しないでください。" };
          },
        });
        record(entry, result);
        const asked = result.approvals.map(({ approval }) => approval.kind);
        assert.ok(asked.includes("edit") || asked.includes("write"), `no edit approval (asked: ${asked.join(", ")})`);
        assert.equal(seenBeforeApproval, original, "calc.js changed before the approval");
        const calls = toolCalls(result.rows);
        const reads = calls.filter((call) => call.kind === "read");
        if (reads.length === 0) entry.notes.push("the model did not read calc.js first");
        for (const call of reads) assert.ok(!call.approvalId, "read asked for approval");
        const fixed = read("calc.js") ?? "";
        assert.match(fixed, /return a \+ b/, `calc.js after the edit:\n${fixed}`);
        fixUserRow = result.snapshot.rows.find(
          (row): row is UserRowVM => row.kind === "user" && row.text === PROMPTS.fix,
        );
        assert.ok(fixUserRow, "the user row is missing");
        const checkpoint = await until("the checkpoint on the user row", () => {
          const row = chat.snapshot().rows.find((candidate) => candidate.id === fixUserRow?.id);
          return row?.kind === "user" && row.checkpoint;
        });
        assert.ok(checkpoint.files >= 1, JSON.stringify(checkpoint));
        await screenshot(tools, entry, "03-edit-done.png");
      }),
    );

    it(
      "a denial with feedback is what the model receives, and the file is untouched",
      step("deny", async (entry) => {
        const readme = read("README.md");
        let denied = false;
        const result = await turn(chat, PROMPTS.readme, {
          onApproval: (approval) => {
            if (!denied && approval.title.includes("README")) {
              denied = true;
              return { decision: "deny", feedback: PROMPTS.readmeFeedback };
            }
            if (approval.title.includes("USAGE")) return { decision: "allow" };
            return { decision: "deny", feedback: "その操作は不要です。" };
          },
        });
        record(entry, result);
        assert.ok(denied, `the README change never asked (approvals: ${entry.approvals.join("; ")})`);
        assert.equal(read("README.md"), readme, "README.md changed");
        const refused = toolCalls(result.rows).find((call) => call.phase === "denied" && call.title.includes("README"));
        assert.ok(refused, "no denied README card");
        assert.equal(refused.denied?.by, "user");
        assert.equal(refused.denied?.feedback, PROMPTS.readmeFeedback);
        assert.ok(refused.denied?.reason?.includes(PROMPTS.readmeFeedback), `refusal text: ${refused.denied?.reason}`);
        if (!read("USAGE.md")) entry.notes.push("the model did not write USAGE.md after the feedback");
      }),
    );

    it(
      "bash asks first and its output reaches the model",
      step("bash", async (entry) => {
        const result = await turn(chat, PROMPTS.test, {
          onApproval: (approval) =>
            approval.kind === "bash" && /\bnode\b/.test(approval.command ?? "")
              ? { decision: "allow" }
              : { decision: "deny", feedback: "node --test だけを実行してください。" },
        });
        record(entry, result);
        const bash = result.approvals.find(({ approval }) => approval.kind === "bash");
        assert.ok(bash, `no bash approval (asked: ${entry.approvals.join("; ")})`);
        const ran = toolCalls(result.rows).find((call) => call.kind === "bash" && call.phase === "done");
        assert.ok(ran, `no finished bash call: ${entry.tools.join("; ")}`);
        const output = await resultText(chat, ran);
        assert.match(output, /pass|fail|ok/i, `bash output: ${output.slice(0, 400)}`);
        assert.ok(answerText(result.rows).trim() !== "", "no report after the command");
      }),
    );

    it(
      "rewinds the code to before the edit",
      step("rewind", async (entry) => {
        assert.ok(fixUserRow, "the edit scenario did not run");
        const before = { calc: read("calc.js"), usage: read("USAGE.md") };
        const data = (await withDialogWatch(tools, entry, () =>
          intent(chat, { kind: "rewind", rowId: fixUserRow?.id as string, what: "code" }),
        )) as { restoredFiles: number; conflicts: string[]; cancelled: boolean };
        entry.notes.push(`rewind: ${JSON.stringify(data)}; USAGE.md existed: ${before.usage !== undefined}`);
        assert.equal(data.cancelled, false);
        assert.deepEqual(data.conflicts, []);
        assert.equal(read("calc.js"), FIXTURE["calc.js"], "calc.js was not restored");
        if (before.usage !== undefined)
          assert.equal(read("USAGE.md"), undefined, "USAGE.md (created later) is still there");
        assert.equal(read("README.md"), FIXTURE["README.md"]);
        await until("the restored notice", () =>
          chat.snapshot().rows.some((row) => row.kind === "notice" && row.code === "rewound"),
        ).catch(() => entry.notes.push("no `rewound` notice row"));
        await screenshot(tools, entry, "04-rewound.png");
      }),
    );

    it(
      "plan mode writes nothing and offers the plan; executing it applies the edits in acceptEdits",
      step("plan", async (entry) => {
        await intent(chat, { kind: "mode.set", mode: "plan" });
        const before = sha(read("calc.js") ?? "");
        const planned = await turn(chat, PROMPTS.plan, {
          onApproval: () => ({ decision: "deny", feedback: "プランモードです。計画だけを書いてください。" }),
        });
        record(entry, planned);
        assert.equal(sha(read("calc.js") ?? ""), before, "plan mode changed calc.js");
        const plan = await until("the plan card", () => chat.snapshot().plan, { timeoutMs: 10_000 });
        assert.ok(plan.markdown.trim().length > 0, "empty plan");
        await sleep(800);
        await screenshot(tools, entry, "05-plan.png");

        await intent(chat, { kind: "plan.resolve", action: "executeAcceptEdits" });
        const executed = await settle(chat, {
          onApproval: (approval) =>
            approval.kind === "bash" && /\bnode\b/.test(approval.command ?? "")
              ? { decision: "allow" }
              : approval.kind === "edit" || approval.kind === "write"
                ? { decision: "allow" }
                : { decision: "deny", feedback: "不要です。" },
          since: Date.now(),
        });
        const execRows = executed.snapshot.rows.slice(
          executed.snapshot.rows.findIndex((row) => row.id === plan.rowId) + 1,
        );
        record(entry, { rows: execRows, approvals: executed.approvals, snapshot: executed.snapshot, durationMs: 0 });
        assert.equal(chat.snapshot().mode, "acceptEdits");
        const editAsked = executed.approvals.filter(
          ({ approval }) => approval.kind === "edit" || approval.kind === "write",
        );
        assert.deepEqual(editAsked, [], "acceptEdits asked for an edit inside the workspace");
        const calc = read("calc.js") ?? "";
        assert.match(calc, /subtract/, `calc.js after executing the plan:\n${calc}`);
        assert.match(calc, /divide/);
        await intent(chat, { kind: "mode.set", mode: "ask" });
      }),
    );

    it(
      "web search through Brave (key typed into the extension's own input box)",
      step("web", async function (this: Mocha.Context, entry) {
        const key = readKey(LIVE.braveKeyFile);
        if (!key) {
          entry.notes.push("skipped: PIA_LIVE_BRAVE_KEY_FILE is not set");
          this.skip();
        }
        const command = vscode.commands.executeCommand("piAtelier.setWebSearchKey", { provider: "brave" });
        const input = tools.page.locator(".quick-input-widget input.input");
        await input.waitFor({ state: "visible", timeout: 15_000 });
        await input.fill(key as string);
        await tools.page.keyboard.press("Enter");
        await command;
        // The key reaches Pi when it starts: the chat restarts by itself once it is idle.
        let restarted = false;
        await until(
          "the chat to restart with the key",
          () => {
            if (chat.snapshot().link.state === "starting") restarted = true;
            return restarted && chat.snapshot().link.state === "ready";
          },
          { timeoutMs: 30_000, intervalMs: 20 },
        ).catch(async () => {
          entry.notes.push("the chat did not restart by itself after the key was stored; restarting it");
          await intent(chat, { kind: "process.restart" });
          await until("ready", () => chat.snapshot().link.state === "ready", { timeoutMs: 60_000 });
        });

        const result = await turn(chat, PROMPTS.web, {
          onApproval: (approval) => (approval.kind === "webFetch" ? { decision: "allow" } : { decision: "deny" }),
        });
        record(entry, result);
        const searches = toolCalls(result.rows).filter((call) => call.name === "web_search");
        assert.ok(searches.length > 0, `no web_search call: ${entry.tools.join("; ")}`);
        const done = searches.find((call) => call.phase === "done" && !call.result?.isError);
        assert.ok(done, `web_search failed: ${await resultText(chat, searches[0] as never)}`);
        const text = await resultText(chat, done);
        assert.ok(/https?:\/\//.test(text), `search result without URLs: ${text.slice(0, 300)}`);
        if (!/https?:\/\//.test(answerText(result.rows))) entry.notes.push("the answer cites no URL");
        await sleep(500);
        await screenshot(tools, entry, "06-web.png");
      }),
    );

    it(
      "calls a tool of an MCP server through Pi's built-in MCP client",
      step("mcp", async (entry) => {
        const server = path.join(run().repoRoot, "test", "mocks", "fake-mcp.mjs");
        const log = path.join(run().stateDir, "live-mcp.jsonl");
        fs.writeFileSync(
          path.join(run().agentDir, "mcp.json"),
          `${JSON.stringify(
            {
              mcpServers: {
                notes: {
                  command: process.env.PIA_LIVE_NODE || "node",
                  args: [server],
                  env: { FAKE_MCP_LOG: log },
                  exposure: "direct",
                },
              },
            },
            null,
            2,
          )}\n`,
        );
        await intent(chat, { kind: "process.restart" });
        await until("ready after the restart", () => chat.snapshot().link.state === "ready", { timeoutMs: 60_000 });
        const result = await turn(chat, PROMPTS.mcp, {
          onApproval: (approval) => (approval.kind === "mcp" ? { decision: "allow" } : { decision: "deny" }),
        });
        record(entry, result);
        const call = toolCalls(result.rows).find((candidate) => candidate.kind === "mcp");
        assert.ok(call, `no MCP call: ${entry.tools.join("; ")}`);
        assert.equal(call.phase, "done", JSON.stringify(call.denied ?? call.result));
        assert.match(await resultText(chat, call), /hello from fake-mcp/);
        if (!answerText(result.rows).includes("hello from fake-mcp"))
          entry.notes.push("the answer does not quote the note");
        const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
        assert.match(calls, /tools\/call/, "the MCP server never got the call");
      }),
    );

    it(
      "sends an attached image to a vision model",
      step("image", async (entry) => {
        const png = fs.readFileSync(path.join(run().repoRoot, "media", "icon.png"));
        await intent(chat, {
          kind: "attach.addImage",
          mime: "image/png",
          dataBase64: png.toString("base64"),
          name: "icon.png",
        });
        const result = await turn(chat, PROMPTS.image);
        record(entry, result);
        const user = result.rows.find((row): row is UserRowVM => row.kind === "user");
        assert.ok(
          user?.attachments.some((attachment) => attachment.kind === "image"),
          "the image is not on the message",
        );
        const answer = answerText(result.rows);
        assert.match(answer, JAPANESE, `answer: ${answer}`);
      }),
    );

    it(
      "stops a run while the model is writing",
      step("stop", async (entry) => {
        await intent(chat, { kind: "thinking.set", level: "off" });
        let stopped = false;
        const result = await turn(chat, PROMPTS.count, {
          onPoll: async (snapshot: ChatSnapshot) => {
            if (stopped || snapshot.run.phase !== "generating") return;
            const last = snapshot.rows.at(-1);
            const text = last?.kind === "assistant" ? answerText([last]) : "";
            if (text.length < 120) return;
            stopped = true;
            await intent(chat, { kind: "abort" });
          },
        });
        record(entry, result);
        assert.ok(stopped, "the run ended before it could be stopped");
        const last = assistantRows(result.rows).at(-1);
        assert.equal(last?.status, "aborted", `status: ${last?.status}`);
        assert.ok(!answerText(result.rows).includes("400"), "the model wrote to the end");
        await screenshot(tools, entry, "07-stopped.png");
      }),
    );

    it(
      "a follow-up sent during a run is queued and delivered after it",
      step("followUp", async (entry) => {
        let queued = false;
        let sawQueue = false;
        const result = await turn(chat, PROMPTS.short, {
          onPoll: async (snapshot) => {
            if (snapshot.queue.followUp.length > 0) sawQueue = true;
            if (queued || snapshot.run.phase === "idle") return;
            queued = true;
            await intent(chat, { kind: "send", text: PROMPTS.followUp, delivery: "followUp" });
          },
        });
        record(entry, result);
        assert.ok(queued, "the run ended before the follow-up could be sent");
        if (!sawQueue) entry.notes.push("the queue chip was never observed (delivered at once)");
        const users = result.rows.filter((row): row is UserRowVM => row.kind === "user");
        assert.deepEqual(
          users.map((row) => row.text),
          [PROMPTS.short, PROMPTS.followUp],
        );
        assert.equal(users[1]?.via, "followUp");
        const last = answerText(assistantRows(result.rows).slice(-1));
        if (!last.includes("おわり")) entry.notes.push(`the last answer does not say おわり: ${last.slice(0, 200)}`);
        await intent(chat, { kind: "thinking.set", level: "medium" });
      }),
    );

    it(
      "compacts the conversation on request and keeps going",
      step("compact", async (entry) => {
        const before = chat.snapshot().context;
        const earlier = new Set(chat.snapshot().rows.map((row) => row.id));
        const started = Date.now();
        await intent(chat, { kind: "compact" });
        await settle(chat, { since: started });
        entry.durationMs = Date.now() - started;
        const compaction = chat.snapshot().rows.find((row) => row.kind === "compaction" && !earlier.has(row.id));
        assert.ok(compaction, "no new compaction row");
        const after = chat.snapshot().context;
        entry.notes.push(`context before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
        // The divider sits before the first kept message, above the bottom: the toast says it happened and its
        // "Show" button scrolls there.
        await until("the compaction toast", async () => (await bodyText(frame.frame)).includes("Compacted"), {
          timeoutMs: 10_000,
        });
        await screenshot(tools, entry, "08-compacted.png");
        await frame.frame.getByRole("button", { name: "Show", exact: true }).first().click();
        await sleep(800);
        await screenshot(tools, entry, "08b-compaction-divider.png");
        const result = await turn(chat, PROMPTS.afterCompact);
        record(entry, result);
        if (!answerText(result.rows).includes("calc")) entry.notes.push("after compaction the model forgot calc.js");
      }),
    );

    it(
      "no CSP violation, no webview error and no extension error during the run",
      step("health", async (entry) => {
        const log = await targetLog(tools, frame.frame);
        await screenshot(tools, entry, "09-final.png");
        assert.deepEqual(log.filter(isCspViolation), []);
        assert.deepEqual(tools.cspViolations(), []);
        assert.deepEqual(tools.webviewErrors(), []);
        const errors = (await api()).logs().filter((line) => line.level === "error");
        const warnings = (await api()).logs().filter((line) => line.level === "warn");
        for (const line of warnings) entry.notes.push(`warn: ${line.message.slice(0, 300)}`);
        assert.deepEqual(
          errors.map((line) => line.message),
          [],
        );
      }),
    );
  });
}
