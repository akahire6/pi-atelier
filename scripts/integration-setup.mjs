// Prepares one run of the VS Code integration tests (`npm run test:integration`, configured in .vscode-test.mjs):
//
//   1. a fresh temp folder with an isolated VS Code profile (user data + extensions), a workspace, a Pi agent
//      dir (models.json pointing at the scripted mock model) and a HOME for Pi; nothing outside it is written,
//      and the real ~/.pi is never used (checked below)
//   2. the test bundle: test/integration/index.ts -> .vscode-test/out/integration.test.cjs (esbuild, CommonJS,
//      because the tests run inside VS Code's extension host)
//
// Environment knobs:
//   PIA_IT_VSCODE_PATH     VS Code executable to use (default on macOS: /Applications/Visual Studio Code.app)
//   PIA_IT_VSCODE_VERSION  download this version into .vscode-test/ instead (for example 1.100.0, the minimum)
//   PIA_IT_KEEP=1          keep the temp folder after the run (it is also kept when the run fails)
//   PIA_TEST_PI_BIN        the `pi` executable to test with (for example .cache/pi-1.7.0/node_modules/.bin/pi, as
//                          `npm run test:pi-compat` installs it); default: the pinned node_modules/.bin/pi
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TEST_BUNDLE = path.join(REPO_ROOT, ".vscode-test", "out", "integration.test.cjs");

const MAC_VSCODE = "/Applications/Visual Studio Code.app/Contents/MacOS/Code";

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertNotRealPiHome(dir) {
  for (const home of new Set([os.homedir(), os.userInfo().homedir])) {
    let forbidden = path.join(home, ".pi");
    try {
      forbidden = fs.realpathSync(forbidden);
    } catch {
      // ~/.pi does not exist: compare with the plain path
    }
    if (isInside(fs.realpathSync(dir), forbidden)) throw new Error(`integration-setup: refusing to use ${dir}`);
  }
}

/** The `pi` executable under test: PIA_TEST_PI_BIN (relative to the current directory) or the pinned one. */
export function piBinPath() {
  const override = process.env.PIA_TEST_PI_BIN?.trim();
  if (override) return path.resolve(override);
  return path.join(REPO_ROOT, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi");
}

/** `pi --version` of the executable under test, so the tests can check what the extension reports. */
function piVersionOf(piPath) {
  if (!fs.existsSync(piPath)) throw new Error(`integration-setup: Pi not found at ${piPath} (PIA_TEST_PI_BIN?)`);
  // A throwaway agent dir and HOME: even `--version` must not see the real ~/.pi.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pia-it-version-"));
  let out;
  try {
    const win = process.platform === "win32";
    out = execFileSync(win ? `"${piPath}"` : piPath, ["--version"], {
      encoding: "utf8",
      timeout: 30_000,
      shell: win,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: scratch,
        HOME: scratch,
        ...(win ? { USERPROFILE: scratch } : {}),
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(out);
  if (!match) throw new Error(`integration-setup: cannot read the version of ${piPath} from: ${out.trim()}`);
  return match[0];
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The VS Code to run: a local installation (no download) unless a version is requested. */
export function resolveVsCode() {
  const version = process.env.PIA_IT_VSCODE_VERSION;
  if (version) return { version };
  const explicit = process.env.PIA_IT_VSCODE_PATH;
  if (explicit) return { executable: explicit };
  if (process.platform === "darwin" && fs.existsSync(MAC_VSCODE)) return { executable: MAC_VSCODE };
  return { version: "stable" };
}

/**
 * Bundles the tests. Throws (and the run stops) when they do not compile.
 * `entry` and `outfile` (relative to the repository) select another suite: the live suite uses them.
 */
export function buildTests({ entry = "test/integration/index.ts", outfile = TEST_BUNDLE } = {}) {
  esbuild.buildSync({
    entryPoints: [path.join(REPO_ROOT, entry)],
    outfile: path.resolve(REPO_ROOT, outfile),
    // jsonc-parser's "main" is a UMD build that requires files esbuild cannot see (as in esbuild.mjs).
    mainFields: ["module", "main"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    sourcemap: "inline",
    logLevel: "warning",
    absWorkingDir: REPO_ROOT,
    alias: { "@shared": path.join(REPO_ROOT, "src/shared") },
    // Provided by the extension host / resolved from the repository's node_modules at run time.
    external: ["vscode", "mocha", "playwright-core"],
  });
  return path.resolve(REPO_ROOT, outfile);
}

/**
 * Creates the sandbox. The tests read its layout from `<state>/run.json` (path in PIA_IT_RUN).
 * The mock model server is started by the tests themselves (inside the extension host, port 0), which then
 * rewrite models.json with its address; until then models.json points at a closed port.
 */
export function createSandbox({ vscodeExecutable, userSettings = {} } = {}) {
  const piPath = piBinPath();
  const piVersion = piVersionOf(piPath);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-it-")));
  const layout = {
    root,
    userDataDir: path.join(root, "ud"),
    extensionsDir: path.join(root, "ext"),
    workspace: path.join(root, "workspace"),
    agentDir: path.join(root, "agent"),
    home: path.join(root, "home"),
    stateDir: path.join(root, "state"),
    piPath,
    piVersion,
    repoRoot: REPO_ROOT,
    // The restore suite starts a second VS Code; when undefined it derives the executable from `vscode.env.appRoot`.
    vscodeExecutable,
  };
  for (const dir of [layout.userDataDir, layout.extensionsDir, layout.workspace, layout.agentDir, layout.home]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(layout.stateDir, { recursive: true });
  assertNotRealPiHome(layout.agentDir);
  assertNotRealPiHome(layout.workspace);

  writeProfile(layout, undefined, userSettings);
  fs.writeFileSync(path.join(layout.workspace, "notes.txt"), "hello from the integration workspace\n");
  // The workspace settings carry a marker the tests use to prove that a workspace value of the machine-scoped
  // `piAtelier.pi.*` settings is ignored.
  writeJson(path.join(layout.workspace, ".vscode", "settings.json"), {
    "piAtelier.pi.env": { ...piEnvOf(layout), PIA_IT_FROM_WORKSPACE: "1" },
  });

  const runFile = path.join(layout.stateDir, "run.json");
  writeJson(runFile, layout);
  return { ...layout, runFile };
}

/** Pi's environment: the sandbox agent dir and HOME, offline. */
function piEnvOf(layout) {
  return {
    PI_CODING_AGENT_DIR: layout.agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    HOME: layout.home,
    ...(process.platform === "win32" ? { USERPROFILE: layout.home } : {}),
  };
}

/**
 * Writes a Pi agent dir (models.json with the mock provider, settings.json) and the VS Code user settings of an
 * isolated profile. `piAtelier.pi.*` is machine scoped, which VS Code reads from user settings only, so the
 * profile's user settings carry them. Also used by the restore suite for its second VS Code instance.
 *
 * @param {{ userDataDir: string, agentDir: string, home: string, piPath: string }} layout
 * @param {string} [baseUrl] the mock model (rewritten by the tests once the mock server listens)
 * @param {Record<string, unknown>} [userSettings] extra VS Code user settings of the profile
 */
export function writeProfile(layout, baseUrl = "http://127.0.0.1:9/v1", userSettings = {}) {
  // Pi: a mock provider and quick retries.
  writeJson(path.join(layout.agentDir, "models.json"), {
    providers: {
      mock: {
        baseUrl,
        api: "openai-completions",
        apiKey: "none",
        compat: {
          supportsDeveloperRole: false,
          supportsStore: false,
          supportsUsageInStreaming: true,
          supportsStrictMode: false,
          maxTokensField: "max_tokens",
        },
        models: [
          {
            id: "mock-model",
            name: "Mock Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 32768,
            maxTokens: 4096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  });
  writeJson(path.join(layout.agentDir, "settings.json"), {
    defaultProvider: "mock",
    defaultModel: "mock-model",
    defaultThinkingLevel: "off",
    retry: { baseDelayMs: 50 },
  });

  writeJson(path.join(layout.userDataDir, "User", "settings.json"), {
    "piAtelier.pi.path": layout.piPath,
    "piAtelier.pi.env": piEnvOf(layout),
    "piAtelier.local.autoDetect": false,
    "workbench.startupEditor": "none",
    "workbench.tips.enabled": false,
    "workbench.enableExperiments": false,
    "update.mode": "none",
    "extensions.autoCheckUpdates": false,
    "extensions.autoUpdate": false,
    "telemetry.telemetryLevel": "off",
    "git.enabled": false,
    ...userSettings,
  });
}

/**
 * Gives the owner write access to `dir` and everything below it (links are not followed). The extension makes its
 * copies of the Pi extensions read-only (0555), and a folder without write access cannot be emptied.
 */
function makeWritable(dir) {
  let entries = [];
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) return;
    fs.chmodSync(dir, stat.mode | (stat.isDirectory() ? 0o700 : 0o200));
    if (stat.isDirectory()) entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) makeWritable(path.join(dir, name));
}

/** Removes the sandbox when the CLI exits, unless the run failed or PIA_IT_KEEP=1. */
export function cleanupOnExit(root) {
  process.on("exit", (code) => {
    if (code !== 0 || process.env.PIA_IT_KEEP === "1") {
      console.log(`[integration] kept the sandbox: ${root}`);
      return;
    }
    try {
      makeWritable(root);
      // VS Code and Pi may still be writing for a moment after the run: retry for a few seconds.
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (err) {
      console.log(`[integration] could not remove ${root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
