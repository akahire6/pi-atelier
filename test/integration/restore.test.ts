// Restore after "Developer: Reload Window", driven like a user in a SECOND VS Code.
//
// The test window cannot check this itself: in a test run VS Code keeps all storage in memory (its log says
// "Creating shared storage database at ':memory:'" and no workspace state.vscdb is ever written) and exits as
// soon as its extension host goes away, which a reload does. So this suite starts another VS Code from the same
// installation as a normal Extension Development Host (no test runner) on its own temp profile and workspace,
// attaches to it over the DevTools protocol, and uses its UI: the command palette, the chat composer, the reload.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Frame, Page } from "playwright-core";
import * as vscode from "vscode";
import { messageText, text } from "../mocks/openai-server";
import { bodyText, type ChatFrame, connectDevTools, type DevTools, isCspViolation, targetLog } from "./devtools";
import { EXTENSION_ID, mockModel, run, sleep, until } from "./env";

const FIRST = { prompt: "Hello before the reload", answer: "Answer written before the reload." };
const SECOND = { prompt: "Still there after the reload?", answer: "Yes, same session after the reload." };

interface Instance {
  child: ChildProcess;
  tools: DevTools;
  output: string[];
  close(): Promise<void>;
}

/** The main executable of the VS Code that runs these tests. */
function vscodeExecutable(): string {
  const known = run().vscodeExecutable;
  if (known) return known;
  const appRoot = vscode.env.appRoot; // <install>/resources/app, or <App>.app/Contents/Resources/app on macOS
  if (process.platform === "darwin") {
    const dir = path.resolve(appRoot, "..", "..", "MacOS");
    const name = fs.readdirSync(dir).find((entry) => !entry.startsWith("."));
    if (!name) throw new Error(`no executable in ${dir}`);
    return path.join(dir, name);
  }
  const install = path.resolve(appRoot, "..", "..");
  const name = process.platform === "win32" ? "Code.exe" : "code";
  return path.join(install, name);
}

/** A second isolated profile + workspace: the main run's settings and agent files with their own paths. */
function prepareSecondProfile(): { userDataDir: string; extensionsDir: string; workspace: string } {
  const main = run();
  const base = path.join(main.root, "restore");
  const dirs = {
    userDataDir: path.join(base, "ud"),
    extensionsDir: path.join(base, "ext"),
    workspace: path.join(base, "workspace"),
    agentDir: path.join(base, "agent"),
    home: path.join(base, "home"),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  for (const file of ["models.json", "settings.json"]) {
    fs.copyFileSync(path.join(main.agentDir, file), path.join(dirs.agentDir, file));
  }
  const settingsFile = path.join(main.userDataDir, "User", "settings.json");
  const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
  const env = { ...(settings["piAtelier.pi.env"] as Record<string, string>) };
  env.PI_CODING_AGENT_DIR = dirs.agentDir;
  env.HOME = dirs.home;
  if (env.USERPROFILE) env.USERPROFILE = dirs.home;
  settings["piAtelier.pi.env"] = env;
  fs.mkdirSync(path.join(dirs.userDataDir, "User"), { recursive: true });
  fs.writeFileSync(path.join(dirs.userDataDir, "User", "settings.json"), JSON.stringify(settings, null, 2));
  fs.copyFileSync(path.join(main.workspace, "notes.txt"), path.join(dirs.workspace, "notes.txt"));
  return dirs;
}

/** The extension host's environment minus what belongs to the running VS Code (IPC hooks, Electron-as-Node…). */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("VSCODE_") || key.startsWith("ELECTRON_") || key.startsWith("PIA_")) continue;
    env[key] = value;
  }
  return env;
}

async function launchSecondVsCode(): Promise<Instance> {
  const dirs = prepareSecondProfile();
  const extension = vscode.extensions.getExtension(EXTENSION_ID);
  if (!extension) throw new Error(`${EXTENSION_ID} is not loaded`);
  const args = [
    `--user-data-dir=${dirs.userDataDir}`,
    `--extensions-dir=${dirs.extensionsDir}`,
    `--extensionDevelopmentPath=${extension.extensionPath}`,
    "--disable-extensions",
    "--disable-workspace-trust",
    "--disable-updates",
    "--disable-telemetry",
    "--skip-welcome",
    "--skip-release-notes",
    "--remote-debugging-port=0",
    "--new-window",
    // GitHub's Ubuntu runners do not allow Chromium's sandbox (unprivileged user namespaces are restricted), and
    // @vscode/test-electron passes the same flag to the first VS Code.
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    dirs.workspace,
  ];
  const child = spawn(vscodeExecutable(), args, { env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] });
  const output: string[] = [];
  const keep = (chunk: Buffer) => {
    output.push(chunk.toString("utf8"));
    if (output.length > 400) output.shift();
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let tools: DevTools;
  try {
    tools = await connectDevTools(dirs.userDataDir, 60_000);
  } catch (err) {
    child.kill("SIGKILL");
    throw new Error(`the second VS Code did not start: ${(err as Error).message}\n${output.join("").slice(-2000)}`);
  }
  return {
    child,
    tools,
    output,
    close: async () => {
      await tools.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        await exited;
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Runs a command through the command palette, like a user. Right after startup the palette may not list an
 * extension's commands yet (its contributions are still being registered): close it and try again.
 */
async function runCommand(page: Page, title: string, timeoutMs = 45_000): Promise<void> {
  const input = page.locator(".quick-input-widget .quick-input-box input");
  const row = page.locator(".quick-input-widget .monaco-list-row", { hasText: title }).first();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await page.keyboard.press("F1");
    await input.waitFor({ state: "visible", timeout: 10_000 });
    await input.fill(`>${title}`);
    try {
      await row.waitFor({ state: "visible", timeout: 3_000 });
      await page.keyboard.press("Enter");
      return;
    } catch (err) {
      if (Date.now() < deadline) {
        await page.keyboard.press("Escape");
        await sleep(1_000);
        continue;
      }
      const shown = await page
        .locator(".quick-input-widget")
        .textContent()
        .catch(() => "(no quick input)");
      const file = path.join(run().root, `palette-${Date.now()}.png`);
      await page.screenshot({ path: file }).catch(() => undefined);
      throw new Error(`"${title}" is not in the command palette: ${JSON.stringify(shown)} (screenshot: ${file})`, {
        cause: err,
      });
    }
  }
}

async function editorChat(tools: DevTools, timeoutMs: number): Promise<ChatFrame> {
  return until("a chat tab", async () => (await tools.chatFrames()).find((frame) => frame.location === "editor"), {
    timeoutMs,
  });
}

/** Types into the chat composer and sends with Enter. */
async function sendFromComposer(frame: Frame, prompt: string): Promise<void> {
  const composer = frame.locator("textarea").first();
  await composer.waitFor({ state: "visible", timeout: 30_000 });
  await until("the composer to accept input", () => composer.isEditable(), { timeoutMs: 30_000 });
  // Focus rather than click: a notification toast of the new window can cover the composer (seen on VS Code 1.100
  // under xvfb), and a click would land on the toast.
  await composer.focus();
  await composer.fill(prompt);
  await composer.press("Enter");
  // A window that is still starting can miss the first Enter (the text stays in the composer, as seen once in CI on
  // VS Code stable): press it once more before waiting for the answer.
  const sent = async () => (await composer.inputValue()) === "";
  try {
    await until("the composer to send", sent, { timeoutMs: 15_000 });
  } catch {
    await composer.press("Enter");
    await until("the composer to send after a second Enter", sent, { timeoutMs: 30_000 });
  }
}

export function restoreSuite(): void {
  describe("restore after Developer: Reload Window (second VS Code, driven through its UI)", () => {
    let instance: Instance | undefined;

    after(async () => {
      await instance?.close();
    });

    it("brings the chat tab back with its conversation, and Pi continues the same session", async function () {
      this.timeout(240_000);
      const server = await mockModel();
      instance = await launchSecondVsCode();
      const { tools } = instance;
      await tools.page.locator(".monaco-workbench .part.statusbar").waitFor({ timeout: 60_000 });

      await runCommand(tools.page, "Pi Atelier: Open Chat in New Tab");
      const before = await editorChat(tools, 60_000);
      server.enqueue([text(FIRST.answer)]);
      const firstRequest = server.requests.length;
      await sendFromComposer(before.frame, FIRST.prompt);
      await until("the answer in the tab", async () => (await bodyText(before.frame)).includes(FIRST.answer), {
        timeoutMs: 60_000,
      });
      assert.equal(server.requests.length, firstRequest + 1);
      // The webview saves its state (debounced) and the chat registry its records; then reload like a user.
      await sleep(1_500);
      await runCommand(tools.page, "Developer: Reload Window");
      await until("the old chat frame to go away", () => before.frame.isDetached(), { timeoutMs: 30_000 });

      const after = await editorChat(tools, 90_000);
      await until(
        "the restored conversation in the tab",
        async () => {
          const shown = await bodyText(after.frame);
          return shown.includes(FIRST.prompt) && shown.includes(FIRST.answer);
        },
        { timeoutMs: 60_000 },
      );
      const tabTitles = await tools.page.locator(".tabs-container .tab .label-name").allInnerTexts();
      assert.equal(tabTitles.length, 1, `expected only the chat tab, got ${JSON.stringify(tabTitles)}`);

      // Pi resumes the same session file: the next request carries the conversation from before the reload.
      server.enqueue([text(SECOND.answer)]);
      await sendFromComposer(after.frame, SECOND.prompt);
      await until("the answer after the reload", async () => (await bodyText(after.frame)).includes(SECOND.answer), {
        timeoutMs: 60_000,
      });
      const request = server.lastRequest();
      assert.deepEqual(request.messages.filter((message) => message.role === "user").map(messageText), [
        FIRST.prompt,
        SECOND.prompt,
      ]);
      assert.ok(
        request.messages.some((message) => message.role === "assistant" && messageText(message) === FIRST.answer),
      );

      // The restored page loaded before we could look: its target's log is replayed from the start.
      const log = await targetLog(tools, after.frame);
      await sleep(300);
      assert.deepEqual(log.filter(isCspViolation), []);
      assert.deepEqual(
        log.filter((entry) => entry.type === "exception"),
        [],
      );
      assert.deepEqual(tools.webviewErrors(), []);
    });
  });
}
