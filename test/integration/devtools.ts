// A window into the webviews through the DevTools protocol. VS Code is started with `--remote-debugging-port=0`
// (.vscode-test.mjs); Chromium writes the port it picked to <user-data-dir>/DevToolsActivePort. Playwright
// attaches to the workbench (including the out-of-process webview frames) without changing any webview code.
//
// What it gives the tests:
//   - every console message and log entry of every frame from the moment of attaching. Chromium reports a
//     Content Security Policy violation as a log entry ("Refused to …"), so a violation in a webview shows up
//     here even though the webview itself does not report it;
//   - uncaught exceptions (`pageerror`) of every frame;
//   - the chat webviews' content frames, to read the rendered DOM and to install a `securitypolicyviolation`
//     listener for what happens after the page has loaded.
import fs from "node:fs";
import path from "node:path";
import { type Browser, type ConsoleMessage, chromium, type Frame, type Page } from "playwright-core";
import { run, until } from "./env";

export interface CollectedMessage {
  type: string;
  text: string;
  url: string;
  at: number;
}

export interface ChatFrame {
  frame: Frame;
  location: "sidebar" | "editor";
}

export interface DevTools {
  readonly browser: Browser;
  readonly page: Page;
  readonly messages: CollectedMessage[];
  /** Uncaught errors of every frame (with their stacks) since attaching. */
  readonly pageErrors: string[];
  /** The uncaught errors that come from a webview (their stack points at webview resources). */
  webviewErrors(): string[];
  /** Log entries and console messages of any frame that report a CSP violation (since attaching). */
  cspViolations(): CollectedMessage[];
  /** The content frames of the Pi Atelier chat webviews that are currently loaded. */
  chatFrames(): Promise<ChatFrame[]>;
  close(): Promise<void>;
}

const CSP_PATTERN = /Content Security Policy|Refused to (load|execute|apply|connect|create|frame)/i;

/** Webview pages and the resources they load (`webview.asWebviewUri`). */
const WEBVIEW_RESOURCE = /vscode-webview:\/\/|vscode-resource\.vscode-cdn\.net|vscode-cdn\.net/;

let current: DevTools | undefined;

function devToolsPort(userDataDir: string): number | undefined {
  try {
    const text = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8");
    const port = Number(text.split("\n")[0]);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

async function chatFrameOf(frame: Frame): Promise<ChatFrame | undefined> {
  if (!frame.url().startsWith("vscode-webview://")) return undefined;
  try {
    const init = await frame.evaluate(() => document.getElementById("pia-init")?.textContent ?? null);
    if (!init) return undefined;
    const parsed = JSON.parse(init) as { view?: string; location?: string; productName?: string };
    if (parsed.view !== "chat" || (parsed.location !== "sidebar" && parsed.location !== "editor")) return undefined;
    return { frame, location: parsed.location };
  } catch {
    return undefined; // detached or still loading
  }
}

/** Attaches to the VS Code whose user data dir is `userDataDir` (started with `--remote-debugging-port=0`). */
export async function connectDevTools(userDataDir: string, timeoutMs = 10_000): Promise<DevTools> {
  const port = await until("the DevTools port of VS Code", () => devToolsPort(userDataDir), { timeoutMs });
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = await until("a browser context", () => browser.contexts()[0], { timeoutMs });
  const page = await until(
    "the workbench page",
    () => context.pages().find((candidate) => candidate.url().includes("workbench")),
    { timeoutMs },
  );
  // Under xvfb (CI) the window may not hold the system focus, and then focus moves into webviews unreliably: let the
  // workbench behave as the focused window. Best effort; a real display does not need it.
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  } catch {
    // Older Chromium or a closed session: the tests still run, as before.
  }
  const messages: CollectedMessage[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message: ConsoleMessage) => {
    messages.push({ type: message.type(), text: message.text(), url: message.location().url, at: Date.now() });
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.stack ?? `${error.name}: ${error.message}`);
  });
  return {
    browser,
    page,
    messages,
    pageErrors,
    cspViolations: () => messages.filter((message) => CSP_PATTERN.test(message.text)),
    webviewErrors: () => pageErrors.filter((stack) => WEBVIEW_RESOURCE.test(stack)),
    chatFrames: async () => {
      const found = await Promise.all(page.frames().map(chatFrameOf));
      return found.filter((frame): frame is ChatFrame => frame !== undefined);
    },
    close: async () => {
      if (current?.browser === browser) current = undefined;
      // Disconnects only: the workbench keeps running.
      await browser.close().catch(() => undefined);
    },
  };
}

/** The test window's own DevTools connection (one per extension host). */
export async function devtools(): Promise<DevTools> {
  current ??= await connectDevTools(run().userDataDir);
  return current;
}

/** Installs (once per document) a `securitypolicyviolation` listener that keeps what it sees on `window`. */
export async function watchCsp(frame: Frame): Promise<void> {
  await frame.evaluate(() => {
    const w = window as unknown as { __piaCsp?: string[] };
    if (w.__piaCsp) return;
    w.__piaCsp = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      w.__piaCsp?.push(`${event.violatedDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}`);
    });
  });
}

export async function cspSeen(frame: Frame): Promise<string[]> {
  return frame.evaluate(() => (window as unknown as { __piaCsp?: string[] }).__piaCsp ?? []);
}

/** The text the page shows (rendered text: hidden elements and collapsed whitespace excluded). */
export async function bodyText(frame: Frame): Promise<string> {
  // biome-ignore lint/performance/useDomNodeTextContent: the rendered text is the point
  return frame.evaluate(() => document.body?.innerText ?? "");
}

const targetLogs = new WeakMap<Frame, Promise<CollectedMessage[]>>();

/**
 * The log of the webview process that holds `frame`, from its start: `Log.enable` replays every entry collected
 * before attaching, so a CSP violation while the page was loading is found even when we attached later. The
 * returned array keeps growing while the session lives. A webview's content frame shares its target with the
 * outer webview frame, so this walks up to the frame that owns a CDP target.
 */
export async function targetLog(tools: DevTools, frame: Frame): Promise<CollectedMessage[]> {
  let owner: Frame | null = frame;
  while (owner) {
    const known = targetLogs.get(owner);
    if (known) return known;
    const candidate: Frame = owner;
    try {
      const session = await tools.page.context().newCDPSession(candidate);
      const entries: CollectedMessage[] = [];
      session.on("Log.entryAdded", (event) => {
        entries.push({ type: event.entry.level, text: event.entry.text, url: event.entry.url ?? "", at: Date.now() });
      });
      session.on("Runtime.exceptionThrown", (event) => {
        const details = event.exceptionDetails;
        entries.push({
          type: "exception",
          text: details.exception?.description ?? details.text,
          url: details.url ?? "",
          at: Date.now(),
        });
      });
      await session.send("Log.enable");
      await session.send("Runtime.enable");
      const ready = Promise.resolve(entries);
      targetLogs.set(candidate, ready);
      return ready;
    } catch {
      owner = candidate.parentFrame();
    }
  }
  throw new Error(`no CDP target owns the frame ${frame.url()}`);
}

export function isCspViolation(message: CollectedMessage): boolean {
  return CSP_PATTERN.test(message.text);
}
