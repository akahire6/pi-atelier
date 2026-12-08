// A chat in an editor tab, end to end in a real VS Code: the real Pi (pinned) answers through the scripted mock
// model, the session snapshot follows, and the webview renders it (Markdown, Shiki, KaTeX) under its CSP.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import * as vscode from "vscode";
import type { TestSurfaceInfo } from "../../src/host/testApi";
import { type MockOpenAIServer, messageText, text, toolCall, toolResults } from "../mocks/openai-server";
import { bodyText, type ChatFrame, type DevTools, devtools, isCspViolation, targetLog, watchCsp } from "./devtools";
import { api, mockModel, run, sleep, until } from "./env";
import { chatViews } from "./views.test";

/** What the mock model answers to the first prompt; phase 2 looks for it after the reload. */
export const FIRST_PROMPT = "Say hello";
export const FIRST_ANSWER_MARK = "Hello from the mock model";
const ANSWER = [
  "Hello from the **mock** model.",
  "",
  "```ts",
  "const answer: number = 42;",
  "```",
  "",
  "Euler: $e^{i\\pi} + 1 = 0$",
].join("\n");

export function assistantText(snapshot: ChatSnapshot): string {
  return snapshot.rows
    .flatMap((row) => (row.kind === "assistant" ? row.blocks : []))
    .map((block) => (block.kind === "text" ? block.text : ""))
    .join("\n");
}

export function userTexts(snapshot: ChatSnapshot): string[] {
  return snapshot.rows.flatMap((row) => (row.kind === "user" ? [row.text] : []));
}

export async function panelSurface(slot?: string): Promise<TestSurfaceInfo | undefined> {
  return (await api()).surfaces().find((surface) => surface.kind === "panel" && (!slot || surface.slot === slot));
}

export async function editorFrame(tools: DevTools): Promise<ChatFrame> {
  return until("the chat tab's frame", async () =>
    (await tools.chatFrames()).find((frame) => frame.location === "editor"),
  );
}

export function chatTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("piAtelier.chatPanel"));
}

export function chatSuite(): void {
  describe("chat in an editor tab", () => {
    let tools: DevTools;
    let server: MockOpenAIServer;
    let slot = "";

    const session = async () => {
      const found = (await api()).session(slot);
      if (!found) throw new Error(`no chat in ${slot}`);
      return found;
    };

    before(async () => {
      tools = await devtools();
      server = await mockModel();
    });

    it("`piAtelier.openInEditor` opens a tab whose webview posts ready and receives a snapshot", async () => {
      const testApi = await api();
      const existing = new Set(testApi.surfaces().map((surface) => surface.slot));
      await vscode.commands.executeCommand("piAtelier.openInEditor");
      const surface = await until("the chat tab to be ready with a snapshot", () =>
        testApi
          .surfaces()
          .find(
            (candidate) =>
              candidate.kind === "panel" &&
              !existing.has(candidate.slot) &&
              candidate.ready &&
              (candidate.posted.snapshot ?? 0) > 0,
          ),
      );
      slot = surface.slot;
      assert.equal(surface.received.ready, 1);
      assert.equal(testApi.targetSlot(), slot, "commands do not act on the active chat tab");
      assert.equal(chatTabs().length, 1);
      assert.equal(chatTabs()[0]?.isActive, true);

      const chat = await session();
      const link = await until("Pi to start for the tab", () => {
        const state = chat.snapshot().link;
        return state.state !== "starting" && state.state !== "cold" && state;
      });
      assert.equal(link.state, "ready", JSON.stringify(link));
      const snapshot = chat.snapshot();
      assert.equal(snapshot.mode, "ask");
      assert.equal(snapshot.model?.id, "mock-model");
      assert.equal(snapshot.onboarding, undefined, `onboarding is shown: ${JSON.stringify(snapshot.onboarding)}`);
    });

    it("streams the mock model's answer into the snapshot and the webview", async () => {
      const chat = await session();
      const firstRequest = server.requests.length;
      server.enqueue([text(ANSWER, { chunkSize: 6, delayMs: 5 })]);
      const before = await panelSurface(slot);

      const sent = await chat.handleIntent({ kind: "send", text: FIRST_PROMPT, delivery: "auto" });
      assert.equal(sent.ok, true, JSON.stringify(sent));
      const settled = await until(
        "the run to settle with the answer",
        () => {
          const snapshot = chat.snapshot();
          return snapshot.run.phase === "idle" && assistantText(snapshot).includes("Euler") && snapshot;
        },
        { timeoutMs: 60_000 },
      );
      assert.deepEqual(userTexts(settled), [FIRST_PROMPT]);
      assert.ok(assistantText(settled).includes("Hello from the **mock** model."));
      const last = settled.rows.at(-1);
      assert.equal(last?.kind === "assistant" ? last.status : last?.kind, "stop");
      assert.equal(server.requests.length, firstRequest + 1);
      const request = server.requests[firstRequest];
      assert.ok(request?.messages.some((message) => message.role === "user" && messageText(message) === FIRST_PROMPT));

      const after = await panelSurface(slot);
      assert.ok((after?.posted.deltas ?? 0) > (before?.posted.deltas ?? 0), "no delta batch reached the webview");

      const chatFrame = await editorFrame(tools);
      await watchCsp(chatFrame.frame);
      await until("the answer in the webview", async () =>
        (await bodyText(chatFrame.frame)).includes(FIRST_ANSWER_MARK),
      );
      // Shiki's language chunk and KaTeX are loaded lazily: both must work under the webview's CSP.
      const rendered = () =>
        chatFrame.frame.evaluate(() => ({
          highlighted: document.querySelector('.pia-md-code pre[data-highlighted] span[style*="color"]') !== null,
          math: document.querySelector(".pia-md-math .katex") !== null,
          code: document.querySelector(".pia-md-code")?.outerHTML.slice(0, 400) ?? "no code block",
          mathHtml: document.querySelector(".pia-md-math")?.outerHTML.slice(0, 200) ?? "no math",
        }));
      try {
        await until("Shiki and KaTeX to render", async () => {
          const state = await rendered();
          return state.highlighted && state.math;
        });
      } catch (err) {
        throw new Error(`${(err as Error).message}: ${JSON.stringify(await rendered())}`);
      }
    });

    it("Ask mode: `read` runs without asking; `write` waits in the approval dock until allowed", async () => {
      const chat = await session();
      const workspace = run().workspace;
      const target = path.join(workspace, "written.txt");
      const firstRequest = server.requests.length;
      server.enqueue(
        [toolCall("read", { path: "notes.txt" }, { id: "call_read" })],
        [toolCall("write", { path: "written.txt", content: "written by the mock model\n" }, { id: "call_write" })],
        (request) => [text(`Done (${toolResults(request)[0]?.text.trim() ?? "no result"}).`)],
      );
      const sent = await chat.handleIntent({
        kind: "send",
        text: "Read notes.txt, then write written.txt",
        delivery: "auto",
      });
      assert.equal(sent.ok, true, JSON.stringify(sent));

      const asked: string[] = [];
      const approval = await until(
        "the write approval",
        () => {
          const snapshot = chat.snapshot();
          for (const pending of snapshot.approvals) if (!asked.includes(pending.toolName)) asked.push(pending.toolName);
          return snapshot.approvals.find((pending) => pending.toolName === "write");
        },
        { timeoutMs: 60_000 },
      );
      assert.deepEqual(asked, ["write"], "read-only tools must not ask (approval.ts: readOnly is never held back)");
      assert.equal(approval.kind, "write");
      assert.match(approval.title, /written\.txt/);
      assert.equal(chat.snapshot().run.phase, "awaitingApproval");
      assert.ok(
        toolResults(server.requests[firstRequest + 1] ?? server.lastRequest())[0]?.text.includes(
          "integration workspace",
        ),
        "the read result did not reach the model",
      );
      assert.equal(fs.existsSync(target), false, "the file was written before approval");
      await until("approvalPending", async () => (await api()).contextKeys()["piAtelier.approvalPending"] === true);
      const chatFrame = await editorFrame(tools);
      await until("the approval dock in the webview", async () =>
        (await bodyText(chatFrame.frame)).includes("written.txt"),
      );

      const resolved = await chat.handleIntent({ kind: "approval.resolve", id: approval.id, decision: "allow" });
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      await until(
        "the run to finish",
        () => {
          const snapshot = chat.snapshot();
          return snapshot.run.phase === "idle" && assistantText(snapshot).includes("Done (") && snapshot;
        },
        { timeoutMs: 60_000 },
      );
      assert.equal(fs.readFileSync(target, "utf8"), "written by the mock model\n");
      assert.deepEqual(chat.snapshot().approvals, []);
      await until(
        "approvalPending to clear",
        async () => (await api()).contextKeys()["piAtelier.approvalPending"] === false,
      );
    });

    it("keeps the tab's page while another editor covers it and sends a fresh snapshot when it is back", async () => {
      const shown = await panelSurface(slot);
      const notes = await vscode.workspace.openTextDocument(path.join(run().workspace, "notes.txt"));
      await vscode.window.showTextDocument(notes, { viewColumn: vscode.ViewColumn.Active, preview: false });
      await until("the tab to be hidden", async () => (await panelSurface(slot))?.visible === false);
      const hidden = await panelSurface(slot);
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      const back = await until("the tab to be shown with a new snapshot", async () => {
        const found = await panelSurface(slot);
        return found?.visible && (found.posted.snapshot ?? 0) > (hidden?.posted.snapshot ?? 0) && found;
      });
      assert.equal(back.received.ready, 1, "the tab's webview was reloaded");
      assert.equal(back.sessionKey, shown?.sessionKey);
      assert.equal((await api()).targetSlot(), slot);
    });

    /**
     * Opens notes.txt beside the chat tab, presses alt+p twice on the workbench and checks where focus lands:
     * first the chat input of `location`, then back in the text editor (design: "toggles focus back to the
     * editor"). `document.hasFocus()` depends on the OS window focus, so the active elements are compared
     * instead: the workbench's is the webview <iframe> while a webview has focus.
     */
    /** `piAtelier.focusInput`'s chord: macOS has its own, which types no character (contrib/chat.json). */
    const focusInputChord = process.platform === "darwin" ? "Control+Meta+KeyP" : "Alt+KeyP";

    async function altPRoundTrip(location: "sidebar" | "editor"): Promise<void> {
      const notes = await vscode.workspace.openTextDocument(path.join(run().workspace, "notes.txt"));
      await vscode.window.showTextDocument(notes, { viewColumn: vscode.ViewColumn.Beside, preview: false });
      await sleep(300);
      const expectedSlot = location === "sidebar" ? "sidebar" : slot;
      assert.equal((await api()).targetSlot(), expectedSlot, "commands would act on another chat");
      const frame = await until("the chat's frame", async () =>
        (await tools.chatFrames()).find((candidate) => candidate.location === location),
      );
      const focus = async () => ({
        workbench: await tools.page.evaluate(() => {
          const active = document.activeElement;
          return active?.closest(".monaco-editor") ? "text editor" : (active?.tagName ?? "");
        }),
        composer: await frame.frame.evaluate(() => document.activeElement instanceof HTMLTextAreaElement),
      });
      assert.equal((await focus()).workbench, "text editor");

      await tools.page.keyboard.press(focusInputChord);
      await until(
        "the chat input to get focus",
        async () => {
          const state = await focus();
          return state.workbench === "IFRAME" && state.composer;
        },
        { timeoutMs: 10_000 },
      );

      const uiPosted = async () => (await api()).surfaces().reduce((sum, surface) => sum + (surface.posted.ui ?? 0), 0);
      const uiBefore = await uiPosted();
      await tools.page.keyboard.press(focusInputChord);
      try {
        await until("focus to go back to the text editor", async () => (await focus()).workbench === "text editor", {
          timeoutMs: 10_000,
        });
      } catch (err) {
        const state = await focus();
        const ui = (await uiPosted()) - uiBefore;
        throw new Error(
          `${(err as Error).message}: workbench focus ${state.workbench}, chat input focused ${state.composer}, ` +
            `${ui} UI action(s) posted after the second alt+p (0 means the toggle command did not run)`,
        );
      }
    }

    async function closeTextEditors(): Promise<void> {
      const textTabs = vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .filter((tab) => tab.input instanceof vscode.TabInputText);
      for (const tab of textTabs) await vscode.window.tabGroups.close(tab);
    }

    it("alt+p: text editor -> sidebar chat input -> back to the text editor (keybinding `when` clauses)", async () => {
      await vscode.commands.executeCommand(`${(await chatViews()).expected}.focus`);
      await until("the sidebar chat", async () =>
        (await api()).surfaces().find((surface) => surface.kind === "sidebar" && surface.visible && surface.ready),
      );
      try {
        await altPRoundTrip("sidebar");
      } finally {
        await closeTextEditors();
      }
    });

    it("alt+p: text editor -> chat tab input -> back to the text editor beside it", async () => {
      // Without a visible sidebar chat, commands act on the last used chat tab.
      const views = await chatViews();
      await vscode.commands.executeCommand(
        views.inSecondary ? "workbench.action.closeAuxiliaryBar" : "workbench.action.closeSidebar",
      );
      try {
        await altPRoundTrip("editor");
      } finally {
        await closeTextEditors();
        await vscode.commands.executeCommand(`${views.expected}.focus`);
      }
    });

    it("New Session (the side bar's and the tab's `+`) opens a new tab and leaves the chat it came from alone", async () => {
      const testApi = await api();
      const keyOf = (wanted: string) => testApi.surfaces().find((surface) => surface.slot === wanted)?.sessionKey;
      const newPanel = (known: Set<string>) =>
        until("a new chat tab with a snapshot", () =>
          testApi
            .surfaces()
            .find(
              (surface) =>
                surface.kind === "panel" &&
                !known.has(surface.slot) &&
                surface.ready &&
                surface.sessionKey !== undefined &&
                (surface.posted.snapshot ?? 0) > 0,
            ),
        );
      const sidebar = testApi.surfaces().find((surface) => surface.kind === "sidebar" && surface.sessionKey);
      assert.ok(sidebar, "no sidebar chat with a session");
      const tabsBefore = chatTabs().length;
      const opened: string[] = [];
      const openedTabs: vscode.Tab[] = [];
      /** The tab a command just opened is the active one: keep it to close it afterwards. */
      const keepActiveTab = () => {
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        assert.ok(tab && chatTabs().includes(tab), "the active tab is not a chat tab");
        openedTabs.push(tab);
      };
      try {
        const known = new Set(testApi.surfaces().map((surface) => surface.slot));
        await vscode.commands.executeCommand("piAtelier.chatView.newSession");
        const fromSidebar = await newPanel(known);
        opened.push(fromSidebar.slot);
        keepActiveTab();
        assert.equal(keyOf(sidebar.slot), sidebar.sessionKey, "the sidebar chat lost its session");
        assert.equal(chatTabs().length, tabsBefore + 1);
        assert.equal(testApi.targetSlot(), fromSidebar.slot, "the new tab is not the active chat");
        assert.equal(testApi.session(fromSidebar.slot)?.cwd, testApi.session(sidebar.slot)?.cwd);

        known.add(fromSidebar.slot);
        await vscode.commands.executeCommand("piAtelier.newSession");
        const fromTab = await newPanel(known);
        opened.push(fromTab.slot);
        keepActiveTab();
        assert.equal(keyOf(fromSidebar.slot), fromSidebar.sessionKey, "the tab lost its session");
        assert.notEqual(fromTab.sessionKey, fromSidebar.sessionKey);
        assert.equal(chatTabs().length, tabsBefore + 2);
        assert.equal(testApi.targetSlot(), fromTab.slot, "the newest tab is not the active chat");
      } finally {
        try {
          if (openedTabs.length > 0) await vscode.window.tabGroups.close(openedTabs);
        } catch {
          // VS Code 1.100 can replace a webview tab's object after it was read ("Invalid tab not found"). Close the
          // new tabs as the active editor instead, newest first: closing one activates the one opened before it.
          for (let i = 0; i < opened.length; i++) {
            const target = testApi.targetSlot();
            const live = testApi.surfaces().some((surface) => surface.slot === target && !surface.disposed);
            if (target === undefined || !opened.includes(target) || !live) break;
            await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
            await until("the active chat tab to close", () =>
              testApi.surfaces().every((surface) => surface.slot !== target || surface.disposed),
            );
          }
        }
        await until("the new tabs to close", () =>
          opened.every((slot) => !testApi.surfaces().some((surface) => surface.slot === slot && !surface.disposed)),
        );
      }
    });

    it("New Incognito Session opens a tab VS Code does not restore, and Pi writes no session file", async () => {
      const testApi = await api();
      const sessionsDir = path.join(run().agentDir, "sessions");
      const sessionFiles = (): string[] => {
        const out: string[] = [];
        const walk = (dir: string) => {
          for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
            if (entry.isDirectory()) walk(path.join(dir, entry.name));
            else if (entry.name.endsWith(".jsonl")) out.push(path.join(dir, entry.name));
          }
        };
        walk(sessionsDir);
        return out.sort();
      };
      const filesBefore = sessionFiles();
      const known = new Set(testApi.surfaces().map((surface) => surface.slot));
      let openedTab: vscode.Tab | undefined;
      let openedSlot: string | undefined;
      try {
        await vscode.commands.executeCommand("piAtelier.newIncognitoSession");
        const surface = await until("a new incognito tab with a snapshot", () =>
          testApi
            .surfaces()
            .find(
              (candidate) =>
                candidate.kind === "panel" &&
                !known.has(candidate.slot) &&
                candidate.ready &&
                (candidate.posted.snapshot ?? 0) > 0,
            ),
        );
        openedSlot = surface.slot;
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        assert.ok(tab?.input instanceof vscode.TabInputWebview, "the active tab is not a webview");
        openedTab = tab;
        assert.ok(tab.input.viewType.endsWith("piAtelier.incognitoPanel"), tab.input.viewType);
        assert.equal(tab.label, "Incognito chat");
        const chat = testApi.session(surface.slot);
        assert.ok(chat?.incognito, "the new chat is not incognito");

        server.enqueue([text("Nothing to keep.", { chunkSize: 6, delayMs: 5 })]);
        const sent = await chat.handleIntent({ kind: "send", text: "A secret question", delivery: "auto" });
        assert.equal(sent.ok, true, JSON.stringify(sent));
        const settled = await until(
          "the incognito run to settle",
          () => {
            const snapshot = chat.snapshot();
            return snapshot.run.phase === "idle" && assistantText(snapshot).includes("Nothing to keep") && snapshot;
          },
          { timeoutMs: 60_000 },
        );
        assert.equal(settled.session?.file, undefined);
        // The tab title never shows the prompt.
        assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, "Incognito chat");
        assert.deepEqual(sessionFiles(), filesBefore, "Pi wrote a session file for the incognito chat");
      } finally {
        if (openedTab) await vscode.window.tabGroups.close(openedTab);
        if (openedSlot) {
          const slot = openedSlot;
          await until(
            "the incognito tab to close",
            () => !testApi.surfaces().some((surface) => surface.slot === slot && !surface.disposed),
          );
        }
      }
    });

    it("produced no CSP violation and no uncaught error in any webview", async () => {
      const chatFrame = await editorFrame(tools);
      const log = await targetLog(tools, chatFrame.frame);
      await sleep(300);
      assert.deepEqual(log.filter(isCspViolation), []);
      assert.deepEqual(tools.cspViolations(), []);
      assert.deepEqual(tools.webviewErrors(), []);
      const listener = await chatFrame.frame.evaluate(
        () => (window as unknown as { __piaCsp?: string[] }).__piaCsp ?? ["listener missing"],
      );
      assert.deepEqual(listener, []);
      const surfaces = (await api()).surfaces();
      assert.deepEqual(
        surfaces.flatMap((surface) => surface.webviewLogs.filter((line) => line.startsWith("error"))),
        [],
      );
      const errors = (await api()).logs().filter((line) => line.level === "error");
      assert.deepEqual(
        errors.map((line) => line.message),
        [],
      );
    });
  });
}
