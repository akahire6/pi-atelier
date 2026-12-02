// The sidebar chat view in a real workbench: where VS Code puts it, `<viewId>.focus`, the webview handshake
// (ready -> snapshot), visibility with retainContextWhenHidden, the location setting, and CSP.
//
// VS Code >= 1.106 shows the chat in the secondary side bar (`piAtelier.chat`); older versions in the activity bar
// (`piAtelier.chatPrimary`), chosen by the `piAtelier.chatInPrimary` context key.
import assert from "node:assert/strict";
import * as vscode from "vscode";
import type { TestSurfaceInfo } from "../../src/host/testApi";
import { bodyText, type DevTools, devtools, isCspViolation, targetLog, watchCsp } from "./devtools";
import { api, run, sleep, until } from "./env";

export const SECONDARY = "piAtelier.chat";
export const PRIMARY = "piAtelier.chatPrimary";

/** The view that shows the sidebar chat with the default location, and the other one. */
export async function chatViews(): Promise<{ expected: string; other: string; inSecondary: boolean }> {
  const inSecondary = !(await api()).chatInPrimary();
  return inSecondary
    ? { expected: SECONDARY, other: PRIMARY, inSecondary }
    : { expected: PRIMARY, other: SECONDARY, inSecondary };
}

async function sidebar(viewId: string): Promise<TestSurfaceInfo | undefined> {
  return (await api()).surfaces().find((surface) => surface.kind === "sidebar" && surface.viewId === viewId);
}

function snapshots(surface: TestSurfaceInfo | undefined): number {
  return surface?.posted.snapshot ?? 0;
}

export function viewsSuite(): void {
  describe("chat view in the side bar", () => {
    let tools: DevTools;
    let sidebarKey: string | undefined;
    let views: Awaited<ReturnType<typeof chatViews>>;

    before(async () => {
      tools = await devtools();
      views = await chatViews();
    });

    it("`<viewId>.focus` resolves the view; its webview posts ready and receives a snapshot", async () => {
      await vscode.commands.executeCommand(`${views.expected}.focus`);
      const surface = await until("the sidebar webview to be ready with a snapshot", async () => {
        const found = await sidebar(views.expected);
        return found?.ready && snapshots(found) > 0 && found;
      });
      assert.ok(surface.instrumented, "the message counters could not be attached (ChatHub internals changed?)");
      assert.equal(surface.received.ready, 1);
      assert.ok(surface.sessionKey, "the view has no chat");
      assert.equal(await sidebar(views.other), undefined, "the other chat view was resolved too");
      sidebarKey = surface.sessionKey;

      const testApi = await api();
      const session = testApi.session("sidebar");
      assert.equal(session?.key, sidebarKey);
      const link = await until("Pi to start for the sidebar chat", () => {
        const state = session?.snapshot().link;
        return state && state.state !== "starting" && state.state !== "cold" && state;
      });
      assert.equal(link.state, "ready", `Pi did not start: ${JSON.stringify(link)}`);
      assert.equal(link.piVersion, run().piVersion);
      assert.equal(testApi.contextKeys()["piAtelier.chatFocused"], true);
    });

    it("renders in the webview with no CSP violation and no uncaught error", async () => {
      const chat = await until("the sidebar chat frame", async () =>
        (await tools.chatFrames()).find((frame) => frame.location === "sidebar"),
      );
      await watchCsp(chat.frame);
      const log = await targetLog(tools, chat.frame);
      const text = await until("text in the chat view", async () => (await bodyText(chat.frame)).trim());
      assert.ok(text.length > 0);
      await sleep(500);
      assert.deepEqual(log.filter(isCspViolation), [], "CSP violations in the sidebar webview");
      assert.deepEqual(
        log.filter((entry) => entry.type === "exception" || entry.type === "error"),
        [],
        "errors in the sidebar webview",
      );
      assert.deepEqual(tools.cspViolations(), []);
      assert.deepEqual(tools.webviewErrors(), []);
      const surface = await sidebar(views.expected);
      assert.deepEqual(
        surface?.webviewLogs.filter((line) => line.startsWith("error")),
        [],
      );
    });

    it("sits in the expected side bar: closing that bar hides the view, closing the other one does not", async () => {
      const [own, foreign] = views.inSecondary
        ? ["workbench.action.closeAuxiliaryBar", "workbench.action.closeSidebar"]
        : ["workbench.action.closeSidebar", "workbench.action.closeAuxiliaryBar"];
      await vscode.commands.executeCommand(foreign);
      await sleep(500);
      assert.equal((await sidebar(views.expected))?.visible, true, `${foreign} hid the chat`);
      await vscode.commands.executeCommand(own);
      await until("the chat view to be hidden", async () => (await sidebar(views.expected))?.visible === false);
      await until("chatFocused to clear", async () => (await api()).contextKeys()["piAtelier.chatFocused"] === false);
    });

    it("keeps the page while hidden (retainContextWhenHidden) and sends a fresh snapshot when shown", async () => {
      const hidden = await sidebar(views.expected);
      await vscode.commands.executeCommand(`${views.expected}.focus`);
      const shown = await until("the view to be shown with a new snapshot", async () => {
        const found = await sidebar(views.expected);
        return found?.visible && snapshots(found) > snapshots(hidden) && found;
      });
      assert.equal(shown.received.ready, 1, "the webview was reloaded instead of kept");
      assert.equal(shown.sessionKey, sidebarKey);
    });

    it("does not show the other chat view (its `when` clause is false)", async () => {
      try {
        await vscode.commands.executeCommand(`${views.other}.focus`);
      } catch {
        // VS Code may refuse to focus a view whose `when` clause is false; either way nothing must appear.
      }
      await sleep(1_000);
      assert.equal(await sidebar(views.other), undefined);
    });

    it("moves the same chat to the activity bar view when the location is `primary`", async function () {
      if (!views.inSecondary) this.skip(); // below 1.106 the chat is in the activity bar already
      const config = vscode.workspace.getConfiguration("piAtelier");
      const testApi = await api();
      try {
        await config.update("chat.preferredLocation", "primary", vscode.ConfigurationTarget.Global);
        await until("chatInPrimary to turn on", () => testApi.contextKeys()["piAtelier.chatInPrimary"] === true);
        await vscode.commands.executeCommand(`${PRIMARY}.focus`);
        const primary = await until("the activity bar view to show the chat", async () => {
          const found = await sidebar(PRIMARY);
          return found?.ready && found.sessionKey && found;
        });
        assert.equal(primary.sessionKey, sidebarKey, "the activity bar view shows another chat");
        assert.equal((await sidebar(SECONDARY))?.sessionKey, undefined, "both views show the chat");
        await vscode.commands.executeCommand("workbench.action.closeSidebar");
        await until("the activity bar view to be hidden", async () => (await sidebar(PRIMARY))?.visible === false);
      } finally {
        await config.update("chat.preferredLocation", undefined, vscode.ConfigurationTarget.Global);
      }
      await until("chatInPrimary to turn off", () => testApi.contextKeys()["piAtelier.chatInPrimary"] === false);
      await vscode.commands.executeCommand(`${SECONDARY}.focus`);
      const back = await until("the chat back in the secondary side bar", async () => {
        const found = await sidebar(SECONDARY);
        return found?.visible && found.ready && found.sessionKey && found;
      });
      assert.equal(back.sessionKey, sidebarKey);
    });
  });
}
