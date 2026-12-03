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
//   PIA_LIVE_REPORT          where to write the JSON report (default: <sandbox>/state/live-report.json, printed)
//   PIA_IT_GREP / PIA_IT_KEEP / PIA_TEST_PI_BIN / PIA_IT_VSCODE_PATH  as for the integration tests
import path from "node:path";
import { defineConfig } from "@vscode/test-cli";
import { buildTests, cleanupOnExit, createSandbox, REPO_ROOT, resolveVsCode } from "./scripts/integration-setup.mjs";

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
        PIA_LIVE_REPORT: resolveFile(process.env.PIA_LIVE_REPORT) || path.join(sandbox.stateDir, "live-report.json"),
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
