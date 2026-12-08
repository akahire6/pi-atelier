// Shared helpers of the integration tests: the sandbox layout written by scripts/integration-setup.mjs, the
// extension's test API, polling and the scripted mock model.
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import type { PiAtelierTestApi } from "../../src/host/testApi";
import { type MockOpenAIServer, startMockOpenAIServer } from "../mocks/openai-server";

/** `<publisher>.<name>` read from package.json, so replacing the publisher placeholder needs no change here. */
export const EXTENSION_ID = (() => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8")) as {
    publisher: string;
    name: string;
  };
  return `${pkg.publisher}.${pkg.name}`;
})();

export interface RunLayout {
  root: string;
  userDataDir: string;
  extensionsDir: string;
  workspace: string;
  agentDir: string;
  home: string;
  stateDir: string;
  piPath: string;
  /** `pi --version` of `piPath` (the pinned Pi, or PIA_TEST_PI_BIN). */
  piVersion: string;
  repoRoot: string;
  /** The VS Code executable, when the run uses a local installation. */
  vscodeExecutable?: string;
}

let layout: RunLayout | undefined;

export function run(): RunLayout {
  if (layout) return layout;
  const file = process.env.PIA_IT_RUN;
  if (!file) throw new Error("PIA_IT_RUN is not set: run the integration tests with `npm run test:integration`");
  layout = JSON.parse(fs.readFileSync(file, "utf8")) as RunLayout;
  return layout;
}

// --- extension -----------------------------------------------------------------------------------------

export async function api(): Promise<PiAtelierTestApi> {
  const extension = vscode.extensions.getExtension<PiAtelierTestApi | undefined>(EXTENSION_ID);
  if (!extension) throw new Error(`extension ${EXTENSION_ID} is not loaded`);
  const exports = extension.isActive ? extension.exports : await extension.activate();
  if (exports?.version === 1) return exports;
  // A failed activation resolves `activate()` with undefined: the reason is only in the extension host log.
  const reason = activationFailure();
  throw new Error(
    reason
      ? `Pi Atelier failed to activate:\n${reason}`
      : "the extension did not return its test API. Is PIA_TEST_API=1 set, and is dist/extension.js a current " +
          "development build? A production build (npm run build:prod, npm run package) has no test API: run " +
          "`npm run build` first.",
  );
}

/** The lines the extension host logged about a failed activation of Pi Atelier, if any. */
function activationFailure(): string | undefined {
  const logs = path.join(run().userDataDir, "logs");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "exthost.log") files.push(full);
    }
  };
  try {
    walk(logs);
  } catch {
    return undefined;
  }
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const start = lines.findIndex((line) => line.includes(`Activating extension ${EXTENSION_ID} failed`));
    if (start >= 0) return lines.slice(start, start + 6).join("\n");
  }
  return undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Falsy = undefined | null | false | "" | 0;

/** Polls until `probe` returns a truthy value (errors thrown by the probe count as "not yet") and returns it. */
export async function until<T>(
  what: string,
  probe: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Exclude<T, Falsy>> {
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value as Exclude<T, Falsy>;
    } catch (err) {
      lastError = err;
    }
    await sleep(options.intervalMs ?? 100);
  }
  const detail = lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`timed out waiting for ${what}${detail}`);
}

// --- mock model ----------------------------------------------------------------------------------------

let server: MockOpenAIServer | undefined;

/**
 * Starts the scripted model server (once) and points the sandbox's models.json at it. Pi reads models.json when
 * it starts, so chats opened after this call talk to the mock; one started before still has the closed port.
 */
export async function mockModel(): Promise<MockOpenAIServer> {
  if (server) return server;
  server = await startMockOpenAIServer();
  const file = path.join(run().agentDir, "models.json");
  const models = JSON.parse(fs.readFileSync(file, "utf8")) as {
    providers: Record<string, { baseUrl: string }>;
  };
  for (const provider of Object.values(models.providers)) provider.baseUrl = server.baseUrl;
  fs.writeFileSync(file, `${JSON.stringify(models, null, 2)}\n`);
  return server;
}

export async function closeMockModel(): Promise<void> {
  const current = server;
  server = undefined;
  await current?.close();
}
