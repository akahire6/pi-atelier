// VS Code integration tests (`npm run test:integration`). See docs/TESTING.md.
//
// Runs test/integration inside a real VS Code with an isolated profile: a fresh temp user-data dir and
// extensions dir, every other extension disabled, a temp workspace, and Pi (node_modules/.bin/pi, or the one named
// by PIA_TEST_PI_BIN) pointed at a temp agent dir whose models.json names the scripted mock model. The local VS Code
// installation is used (no download) unless PIA_IT_VSCODE_VERSION asks for a specific version.
//
// PIA_IT_GREP runs only the tests whose full title matches (Mocha `grep`).
// PIA_IT_INSPECT=<port> makes the test window's extension host wait for a debugger on that port, and turns off the
// test timeout (.vscode/launch.json, "Debug integration tests").
import { defineConfig } from "@vscode/test-cli";
import { buildTests, cleanupOnExit, createSandbox, REPO_ROOT, resolveVsCode } from "./scripts/integration-setup.mjs";

const inspectPort = process.env.PIA_IT_INSPECT;

const bundle = buildTests();
const vscode = resolveVsCode();
const sandbox = createSandbox({ vscodeExecutable: vscode.executable });
cleanupOnExit(sandbox.root);

export default defineConfig({
  tests: [
    {
      label: vscode.version ? `VS Code ${vscode.version}` : "local VS Code",
      files: bundle,
      // PIA_IT_EXTENSION_PATH tests another copy of the built extension (for example an unpacked VSIX).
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
        // The tests attach to the workbench over the DevTools protocol (port 0: the chosen port is written to
        // <user-data-dir>/DevToolsActivePort) to look inside the webviews: CSP violations, errors, rendered text.
        "--remote-debugging-port=0",
        ...(inspectPort ? [`--inspect-brk-extensions=${inspectPort}`] : []),
      ],
      env: {
        PIA_TEST_API: "1",
        PIA_IT_RUN: sandbox.runFile,
      },
      mocha: {
        ui: "bdd",
        // No timeout while a debugger may hold a test at a breakpoint.
        timeout: inspectPort ? 0 : 120_000,
        slow: 15_000,
        // A real VS Code under xvfb on a shared runner is timing-sensitive (focus, tabs): one retry in CI only.
        // Locally a failure is reported at once.
        retries: process.env.CI ? 1 : 0,
        ...(process.env.PIA_IT_GREP ? { grep: process.env.PIA_IT_GREP } : {}),
      },
    },
  ],
});
