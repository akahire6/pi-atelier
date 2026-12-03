// Live smoke test against a REAL model server (`npm run test:live`). See docs/TESTING.md.
//
// The same isolated VS Code profile, workspace and Pi agent dir as the integration tests
// (scripts/integration-setup.mjs), but the chats talk to a real OpenAI-compatible server: the suite detects it
// with the extension's own detection code, writes the models.json entry the extension would propose, and then
// drives one chat through the main features. Nothing outside the temp folder is read or written, except the
// key files named below (read only).
//
//   PIA_LIVE_URL             server origin (default http://127.0.0.1:8001)
//   PIA_LIVE_KEY_FILE        file holding the server's API key (models.json gets `!cat '<file>'`, never the key)
//   PIA_LIVE_BRAVE_KEY_FILE  file holding a Brave Search API key: enables the web search scenario
//   PIA_LIVE_REPORT          where to write the JSON report, with the screenshots in live-shots/ next to it
//                            (default: .vscode-test/live/<date-time>/live-report.json, kept after the run)
//   PIA_IT_GREP / PIA_IT_KEEP / PIA_TEST_PI_BIN / PIA_IT_VSCODE_PATH  as for the integration tests
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "@vscode/test-cli";
import { buildTests, cleanupOnExit, createSandbox, REPO_ROOT, resolveVsCode } from "./scripts/integration-setup.mjs";

/**
 * Asks the server for its model list before anything starts, so a server that is down (a dropped SSH tunnel,
 * for example), a missing key or a wrong URL fails at once with a plain explanation instead of a test assertion.
 */
async function preflight() {
  const url = (process.env.PIA_LIVE_URL || "http://127.0.0.1:8001").replace(/\/+$/, "");
  const keyFile = process.env.PIA_LIVE_KEY_FILE ? path.resolve(process.env.PIA_LIVE_KEY_FILE) : "";
  const fail = (message) => {
    console.error(`\n[live] ${message}\n`);
    process.exit(1);
  };
  const headers = {};
  if (keyFile) {
    let key;
    try {
      key = fs.readFileSync(keyFile, "utf8").trim();
    } catch (err) {
      fail(`PIA_LIVE_KEY_FILE cannot be read: ${keyFile} (${err.code ?? err.message})`);
    }
    if (!key) fail(`PIA_LIVE_KEY_FILE is empty: ${keyFile}`);
    headers.authorization = `Bearer ${key}`;
  }
  let response;
  try {
    response = await fetch(`${url}/v1/models`, { headers, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    const why = err.cause?.code ?? err.name ?? String(err);
    fail(
      `Nothing answers at ${url} (${why}). Start the model server, or the SSH tunnel to it, then run again. ` +
        "Another server: set PIA_LIVE_URL.",
    );
  }
  if (response.status === 401 || response.status === 403) {
    fail(
      keyFile
        ? `${url} refused the key in ${keyFile} (HTTP ${response.status}).`
        : `${url} wants an API key (HTTP ${response.status}): set PIA_LIVE_KEY_FILE to a file that holds it.`,
    );
  }
  if (!response.ok) fail(`${url}/v1/models answered HTTP ${response.status}: is it an OpenAI-compatible server?`);
  console.log(`[live] ${url} answers; starting VS Code`);
}

await preflight();

const bundle = buildTests({ entry: "test/integration/live/index.ts", outfile: ".vscode-test/out/live.test.cjs" });
const vscode = resolveVsCode();
const sandbox = createSandbox({
  vscodeExecutable: vscode.executable,
  // Dialogs drawn by the workbench (not native ones) can be read and answered over the DevTools protocol.
  userSettings: { "window.dialogStyle": "custom" },
});
cleanupOnExit(sandbox.root);

const resolveFile = (value) => (value ? path.resolve(value) : "");

export default defineConfig({
  tests: [
    {
      label: "live model",
      files: bundle,
      extensionDevelopmentPath: process.env.PIA_IT_EXTENSION_PATH || REPO_ROOT,
      workspaceFolder: sandbox.workspace,
      ...(vscode.executable ? { useInstallation: { fromPath: vscode.executable } } : { version: vscode.version }),
      launchArgs: [
        `--user-data-dir=${sandbox.userDataDir}`,
        `--extensions-dir=${sandbox.extensionsDir}`,
        "--disable-extensions",
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-telemetry",
        "--remote-debugging-port=0",
      ],
      env: {
        PIA_TEST_API: "1",
        PIA_IT_RUN: sandbox.runFile,
        PIA_LIVE_URL: process.env.PIA_LIVE_URL || "http://127.0.0.1:8001",
        PIA_LIVE_KEY_FILE: resolveFile(process.env.PIA_LIVE_KEY_FILE),
        PIA_LIVE_BRAVE_KEY_FILE: resolveFile(process.env.PIA_LIVE_BRAVE_KEY_FILE),
        PIA_LIVE_REPORT:
          resolveFile(process.env.PIA_LIVE_REPORT) ||
          // Not in the sandbox: that is removed after a passing run.
          path.join(
            REPO_ROOT,
            ".vscode-test",
            "live",
            new Date().toISOString().replace(/[:.]/g, "-"),
            "live-report.json",
          ),
        // The MCP scenario starts test/mocks/fake-mcp.mjs with this Node (the extension host's is Electron).
        PIA_LIVE_NODE: process.execPath,
      },
      mocha: {
        ui: "bdd",
        // A real model thinks and calls tools: each scenario gets several minutes.
        timeout: 600_000,
        slow: 60_000,
        ...(process.env.PIA_IT_GREP ? { grep: process.env.PIA_IT_GREP } : {}),
      },
    },
  ],
});
