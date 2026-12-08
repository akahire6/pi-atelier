# Testing Pi Atelier

| Layer | Command | Where it runs |
| --- | --- | --- |
| Unit | `npm test` | Vitest, `vscode` stubbed (`test/mocks/vscode.ts`) |
| End to end without VS Code | `npm run test:e2e` | Vitest, the real Pi (pinned) against the scripted mock model |
| Pi compatibility | `npm run test:pi-compat` | The end-to-end suite once per Pi version (default: pinned and `latest`) |
| Webview | `npm run test:webview` | Playwright (Chromium) on the state galleries, with axe accessibility checks (below) |
| **VS Code integration** | `npm run build && npm run test:integration` | A real VS Code window (this document) |
| Live model | `npm run build && npm run test:live` | A real VS Code window and a **real** model server (below) |

**Windows**: CI runs the unit tests on Windows too (with longer Vitest timeouts and a step time limit), besides the
manifest, type, lint and build checks. The tests that need POSIX shells, tools or signals skip themselves there. When
a test compares paths, build the expectation the way the code does (`path.resolve("/work/app")` is `C:\work\app` on
Windows) instead of writing `/work/app/...`. The end-to-end and VS Code integration tests run on Linux and macOS only:
the end-to-end harness relies on POSIX signals.

In CI (`CI` is set) the VS Code integration tests are retried once: a real VS Code under xvfb on a shared runner is
sensitive to timing (focus moving into webviews, tab objects). The DevTools connection also turns on focus emulation
for the workbench page. A test that fails twice fails the job; locally nothing is retried.

## Running and debugging in VS Code

`.vscode/launch.json` and `.vscode/tasks.json` (Run and Debug view, F5):

| Configuration | What it does |
| --- | --- |
| **Run Pi Atelier** | `npm run build`, then an Extension Development Host with a temporary profile (`--profile-temp`) and every other extension disabled (`--disable-extensions`). The profile starts with default settings: set `piAtelier.pi.path` there if Pi is not on `PATH`. |
| **Run Pi Atelier (watch)** | The same, but starts the `watch` task (esbuild for the host and Pi extensions, `vite build --watch` for the webview), which keeps rebuilding `dist/`. Run **Developer: Reload Window** in the development window to load a change (host, webview or Pi extensions). |
| **Debug unit tests (current file)** | Vitest on the file open in the editor, with breakpoints and without test timeouts. |
| **Debug end-to-end tests (current file)** | The same with `vitest.e2e.config.mts`, for a file in `test/e2e/`. Needs a development build (`npm run build`): the harness refuses a production build. |
| **Debug integration tests** (compound) | `npm run build`, then the integration tests with `PIA_IT_INSPECT=9333`, and attaches to the test window's extension host: breakpoints in `test/integration/` and `src/host/` work. Combine with `PIA_IT_GREP` (in the configuration's `env`) to run one suite. |

The `watch` task alone is under **Tasks: Run Task**.

## Webview tests

`npm run test:webview` starts the Vite dev server and opens the two state galleries
(`src/webview/harness/gallery.html` for the chat, `src/webview/settings/harness/gallery.html` for the settings page) in
Chromium: every frozen fixture state, rendered by the real components, in the dark, light and both high-contrast
themes, and in Japanese. For each page, `test/webview/gallery.spec.ts` checks that

- the cells render (no page errors, no `console.error`, no failed request), and
- axe (`@axe-core/playwright`) finds no **serious** or **critical** WCAG 2.1 A/AA violation inside the cells. Moderate
  and minor ones are listed as annotations of the test.

A new UI state is covered by adding a gallery entry (see `src/webview/harness/gallery.ts`). Chromium comes from
`npx playwright install chromium`, or set `PIA_CHROMIUM` to a Chromium or Chrome binary.

## VS Code integration tests

`npm run test:integration` runs `vscode-test` (`@vscode/test-cli`) with `.vscode-test.mjs`. The tests live in
`test/integration/` and run **inside the extension host** of a real VS Code window, so they use the real
`vscode` API, real webviews and the real Pi.

Always build first: the tests load `dist/extension.js`, `dist/pi-extensions/` and `dist/webview/` as they are.

```bash
npm run build
npm run test:integration          # about 30 s; a VS Code window opens and closes on its own
```

### What a run does

1. `scripts/integration-setup.mjs` bundles `test/integration/index.ts` with esbuild into
   `.vscode-test/out/integration.test.cjs` and creates a temp sandbox (`$TMPDIR/pia-it-*`):
   - an isolated VS Code profile: fresh `--user-data-dir` and `--extensions-dir`, `--disable-extensions`,
     `--skip-welcome`, `--skip-release-notes`, `--disable-telemetry`. Your own VS Code profile is never used;
   - a workspace folder with `notes.txt`;
   - a Pi agent dir with `models.json` (a `mock` provider) and `settings.json`, and a separate `HOME` for Pi.
     The real `~/.pi` is never used (the setup refuses paths inside it).
   `piAtelier.pi.path` (= `node_modules/.bin/pi`, the pinned 1.0.2, or `PIA_TEST_PI_BIN`) and `piAtelier.pi.env`
   (`PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0`, `HOME`) are written to
   the **user settings of the isolated profile**. They are `machine`-scoped settings, which VS Code ignores in
   workspace settings (a test proves it with a marker in the workspace's `.vscode/settings.json`).
2. VS Code starts with `PIA_TEST_API=1`. Only then does `activate()` return a small test API
   (`src/host/testApi.ts`): the extension log lines, the context keys the chat hub set, every chat surface (view
   or tab) with message counters (`ready` received, `snapshot`/`deltas`/`ui` posted…), and the chat sessions.
   Without the variable `activate()` returns `undefined`.
3. The tests start the scripted mock model (`test/mocks/openai-server.ts`, port 0) inside the extension host
   and point the sandbox's `models.json` at it, so every Pi process started afterwards talks to it.
4. VS Code is started with `--remote-debugging-port=0`. The tests attach Playwright (`playwright-core`) to the
   workbench through the DevTools protocol to look **inside the webviews** without changing webview code:
   rendered text, focus, Shiki / KaTeX output, console messages and log entries. A CSP violation is reported
   by Chromium as a log entry ("Refused to …"), so it is caught even though the webview does not report it
   itself; `Log.enable` on a webview's target replays what was logged before the tests attached.
5. The sandbox is deleted when the run passes and kept (path printed) when it fails or with `PIA_IT_KEEP=1`.
   VS Code's own logs are in `<sandbox>/ud/logs/`; the extension's log is captured by the test API.

### What is covered

| Suite | Checks |
| --- | --- |
| activation | activates with no `error` line in the log; finds Pi through `piAtelier.pi.path` (`source: setting`); machine-scoped `pi.*` values in workspace settings are ignored; every contributed command has a handler and every view has its `<viewId>.focus` command; keybindings and menus only name contributed commands; `piAtelier.chatInPrimary` matches the VS Code version |
| chat view in the side bar | `<viewId>.focus` resolves the view in the secondary side bar (≥ 1.106) or the activity bar (older); the webview posts `ready` and gets a snapshot; Pi starts; no CSP violation, no uncaught error; closing that side bar hides it and closing the other does not; hidden then shown keeps the page (`retainContextWhenHidden`: no second `ready`) and sends a fresh snapshot; the other view stays hidden; `chat.preferredLocation: primary` moves the same chat to the activity bar view and back |
| chat in an editor tab | `piAtelier.openInEditor` opens a tab (the target of commands) whose webview gets a snapshot; a prompt sent through the session is answered by the mock model through the real Pi, the snapshot settles with the text, deltas reach the webview, and the page renders it with Shiki highlighting and KaTeX under the CSP; in Ask mode `read` runs without an approval while `write` waits in the approval dock (`approvalPending` context key, the dock in the page, no file yet) and runs once allowed; a tab covered by another editor keeps its page and gets a fresh snapshot when shown again; alt+p round trips from a text editor to the chat input and back (sidebar chat, chat tab); no CSP violation and no error anywhere |
| restore | see below |

### Restore after "Developer: Reload Window"

This cannot be checked in the test window itself: in a test run VS Code keeps all storage in memory (no
workspace `state.vscdb` is written) and exits as soon as its extension host stops, which a reload does (we
tried: exit code 1). So the restore suite starts a **second VS Code** from the same installation as a normal
Extension Development Host (no test runner) with its own temp profile and workspace, attaches to it through
the DevTools protocol and drives it like a user: command palette → "Pi Atelier: Open Chat in New Tab", type a
prompt in the composer and press Enter, wait for the answer, "Developer: Reload Window", then check that the
tab comes back with the conversation, that it is the only tab, that a new prompt reaches the mock model with
the earlier conversation (Pi resumed the same session file), and that the restored page logged no CSP
violation or exception. A second VS Code window appears briefly during this test.

### Options

| Variable | Effect |
| --- | --- |
| `PIA_IT_GREP=<regexp>` | run only the tests whose full title matches (for example `PIA_IT_GREP="chat in an editor tab"`) |
| `PIA_IT_VSCODE_PATH=<executable>` | VS Code to run (default on macOS: `/Applications/Visual Studio Code.app`) |
| `PIA_IT_VSCODE_VERSION=<version>` | download that version into `.vscode-test/` instead (for example `1.100.0`, the minimum in `engines.vscode`); also the default where no local installation is found (`stable`) |
| `PIA_IT_EXTENSION_PATH=<folder>` | test another copy of the built extension, for example an unpacked VSIX (`extension/` folder) |
| `PIA_IT_KEEP=1` | keep the sandbox after a passing run |
| `PIA_TEST_PI_BIN=<pi>` | test with another Pi, for example `.cache/pi-1.7.0/node_modules/.bin/pi` (see below) |
| `PIA_IT_INSPECT=<port>` | the test window's extension host waits for a debugger on that port; no test timeout (see "Running and debugging in VS Code") |

On Linux CI, run under a display server: `xvfb-run -a npm run test:integration`.

Workspace Trust: `@vscode/test-electron` always passes `--disable-workspace-trust`, so the test window is
trusted. No integration test is about trust (Restricted Mode is covered by unit tests).

### Writing a test

- Add a `*.test.ts` file that exports a `describe` block in a function and call it from `index.ts` (order
  matters: later suites use what earlier ones opened). Use `node:assert/strict`.
- Get the extension through `api()` (`env.ts`); poll with `until()` instead of sleeping.
- Use the session API (`api().session(slot).handleIntent(...)`) to act and `snapshot()` to observe. Use
  `devtools()` only for what only the page can show (rendering, focus, CSP).
- Queue the model's turns on `mockModel()` before sending (see `test/mocks/README.md`).
- Type check: `npx tsc -p test/integration/tsconfig.json`.

## Pi compatibility

The pinned devDependency (`node_modules/.bin/pi`) is the lowest Pi we support; users run newer releases.
`PIA_TEST_PI_BIN=<path of a pi executable>` makes `test/mocks/pi-harness.ts` (every e2e test) and
`scripts/integration-setup.mjs` (the integration tests) use that Pi instead; a relative path is resolved against
the current directory. The tests then expect what that Pi reports (`piVersion()` in the harness, `run().piVersion`
in the integration tests).

```bash
npm run test:pi-compat                          # e2e suite on the pinned Pi and on `latest`, with a summary
npm run test:pi-compat -- 1.2.0 1.5 latest      # other versions: exact, ranges or dist-tags ("pinned" works too)
npm run test:pi-compat -- latest -- test/e2e/bridge.test.ts   # after a second `--`: arguments for Vitest
PIA_TEST_PI_BIN=.cache/pi-1.7.0/node_modules/.bin/pi npm run test:integration
```

`scripts/pi-compat.mjs` installs each version once into `.cache/pi-<version>/` (gitignored) with npm, builds the
Pi extensions (`node esbuild.mjs`, skip with `--no-build`) and runs the suite per version. `--list` prints the
resolved matrix (version, source, executable) without running anything; `--no-install` fails instead of
installing. `.github/workflows/pi-compat-nightly.yml` runs the default matrix and the integration tests on the
latest Pi every night.

## Live model smoke test

`npm run test:live` (`.vscode-test.live.mjs`, `test/integration/live/`) uses the same isolated VS Code profile,
workspace and Pi agent dir as the integration tests, but the chat talks to a real OpenAI-compatible server. It
detects the server with the extension's own detection code, writes the `models.json` entry the extension would
propose (a key is referenced as `!cat '<file>'`, never copied), and drives one chat tab through: a Japanese answer
with thinking, read → edit approval → checkpoint, a denial with feedback, bash approval, a code rewind, plan mode
and executing the plan, Brave web search (the key is typed into the extension's own input box), an MCP tool
through Pi's built-in client (`test/mocks/fake-mcp.mjs`), an image, Stop, a queued follow-up and `/compact`.

```bash
npm run build
PIA_LIVE_URL=http://127.0.0.1:8001 \
PIA_LIVE_KEY_FILE=~/path/to/server-key.txt \
PIA_LIVE_BRAVE_KEY_FILE=~/path/to/brave-key.txt \
PIA_LIVE_REPORT=/tmp/pia-live/report.json \
npm run test:live          # 10–20 min, depending on the model
```

Only `PIA_LIVE_URL` is needed (default `http://127.0.0.1:8001`); without `PIA_LIVE_BRAVE_KEY_FILE` the web
scenario is skipped. A real model does not follow a script: the hard checks are about what the extension must do
whatever the model says (nothing is written before approval, a denial's feedback is what the model receives, a
rewind restores the files, plan mode writes nothing); what a capable model should do is a note in the report
(`PIA_LIVE_REPORT`, by default `.vscode-test/live/<date-time>/live-report.json`, with screenshots in `live-shots/` next
to it), printed at the end as `[live] … note:`.

## Manual smoke checklist

Things the integration tests cannot see. Run them on the lowest supported VS Code (1.100) and on the current
stable, in English and Japanese (`Configure Display Language`), before a release. Start with **Run Pi Atelier**
(F5) or by installing the VSIX into a clean profile (`code --profile pia-smoke`).

**Layout and visuals**

- [ ] On ≥ 1.106 the chat appears in the secondary side bar next to other chat views; on 1.100 in the
      activity bar. Dragging the view to another container keeps working after a reload.
- [ ] The sidebar chat is readable at 300 px width; the editor tab chat respects `piAtelier.chat.maxContentWidth`.
- [ ] Every theme kind: Dark Modern, Light Modern, High Contrast Dark, High Contrast Light. Code blocks,
      diffs, the approval dock, focus rings and the context meter stay legible; no hard-coded colors.
- [ ] Codicons render (no empty boxes); KaTeX fonts render; long lines in code blocks scroll horizontally.
- [ ] Window zoom (`Ctrl/Cmd +`, `-`) and `editor.fontSize` / `chat.editor.fontSize` changes.
- [ ] Screen reader (VoiceOver / NVDA): the transcript, the approval dock and run status are announced.

**Input**

- [ ] Japanese IME (macOS Kotoeri, Windows MS-IME): compose with Enter to confirm a candidate — the message is
      not sent; the next Enter sends. Same with `piAtelier.chat.sendKey: modEnter`.
- [ ] macOS with a German or Polish Pro layout: Option+L types `@` / `ł` in an editor and Option+A types `ą`
      in the composer (the extension binds ctrl+cmd chords on macOS instead).
- [ ] alt+p, alt+shift+p, alt+l, alt+t, ctrl+alt+o, alt+a (macOS: ctrl+cmd+p, ctrl+shift+cmd+p, ctrl+cmd+l,
      ctrl+cmd+t, ctrl+o, ctrl+cmd+a) while the chat has focus and while an editor has focus; they do not fire
      twice (VS Code keybinding and webview handler).
- [ ] Paste an image and drag a file into the composer (drag needs Shift in VS Code).

**Lifecycle**

- [ ] "Developer: Reload Window" with a chat tab **in a background tab of its group** (the tests cover the active
      tab): it comes back when selected.
- [ ] Quit and restart VS Code with a sidebar chat and two chat tabs open: all three come back.
- [ ] Incognito: open **New Incognito Session**, run a shell command with more than 50 KB of output and an edit, then
      reload the window. The incognito tab is gone, the others come back; `~/.pi/agent/sessions` has no new file;
      `$TMPDIR/pi-atelier-incognito-<uid>/` is empty; neither the extension's `globalStorage` (`checkpoints/`,
      `tool-output/`), the **Pi Atelier** log file nor the workspace's `state.vscdb` contains the prompt or the command.
- [ ] Remote (SSH / WSL / Dev Container): the extension runs on the remote side and finds Pi there.
- [ ] Restricted Mode (open an untrusted folder): only Ask and Plan are offered; trusting the folder updates the
      chat without a reload.
