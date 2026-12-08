# Webview UI/UX design

> **About this document.** It was written for the AI agents before the code was (see [docs/TEAM.md](../TEAM.md)) and is
> kept as the record of what they were asked to build. Process notes in it, such as "Wave 0", "frozen" contracts, the
> integrator and **(unverified)** research claims, are historical. Where it and the code differ, the code, the
> [README](../../README.md) and [docs/RELEASING.md](../RELEASING.md) are current.

This document specifies the chat and settings webviews of Pi Atelier and the VS Code contributions that surround
them. It is written for implementers who have not seen the discussions that led to it. Read `docs/TEAM.md` first.

The contracts this design relies on already exist and are frozen:

| File                               | Contents                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/shared/protocol/viewmodel.ts` | `ChatSnapshot`, rows, blocks, tool calls, diffs, approvals, dialogs, limits                         |
| `src/shared/protocol/delta.ts`     | `UiDelta`, `applyDelta` / `applyDeltas`, `DeltaBatch`, `checkBatch`, `applyBatch`, `coalesceDeltas` |
| `src/shared/protocol/intents.ts`   | `Intent` union, `IntentReplies`, `parseIntent`                                                      |
| `src/shared/protocol/messages.ts`  | `HostMsg`, `WebMsg`, `InitPayload`, `UiConfig`, `parseWebMsg`, `serializeInit`                      |
| `src/shared/protocol/fixtures/`    | Scenario fixtures (`SCENARIOS`, `scenarioBatches`, `runScenario`, builders)                         |

When this document and those files disagree, the files win; report the mismatch.

## 1. Principles

1. **Show everything Pi shows.** Pi's value is that nothing is hidden: every tool call, its raw arguments and its raw
   result can be inspected, and nothing reaches the model that the user cannot see. Collapsing is fine; removing is not.
2. **Built for local models.** Context windows are 32K–131K, generation is slow, and thinking is common. The UI always
   shows what phase the run is in, how fast it is going, and how much context each thing costs.
3. **The host owns the truth.** The webview is a mirror. It renders a snapshot, applies deltas with the shared pure
   function, and sends intents. It never guesses state.
4. **Keyboard first, IME safe.** Approvals, the composer and the pickers work without a mouse. Japanese input must
   never send a message or trigger a shortcut by accident.
5. **Looks native.** VS Code theme variables and codicons only. No second design language.

## 2. Decisions

These started as open questions; they are settled.

| #   | Question                                              | Decision                                                                                                                                                       | Why                                                                                                                                                               |
| --- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Where are Pi's events turned into UI state?           | In the host. The webview receives `UiDelta`s, never raw Pi events. `applyDelta` lives in `src/shared` and both sides use it                                    | Snapshot and stream cannot drift apart. Partial-JSON parsing, diffing, base64 stripping and token estimates stay out of the webview                               |
| 2   | Markdown renderer                                     | `marked` + `marked-cjk-friendly` + `remend` + our own React renderer. Not `streamdown`                                                                         | `streamdown` assumes Tailwind and weighs about 160 kB gzipped. Japanese text needs CJK-friendly emphasis (`**強調。**次` must be bold)                            |
| 3   | Virtual scrolling                                     | None in v1: turn-based paging + `content-visibility: auto` + native scroll anchoring                                                                           | Chromium only. Avoids the variable-height, sticky, find-in-page and screen-reader problems of virtualization. Fallback if budgets fail: `@tanstack/react-virtual` |
| 4   | Composer editor                                       | Plain `<textarea>` with a highlight overlay and an attachment tray. No TipTap / Lexical / contenteditable                                                      | Native IME and accessibility, zero dependencies; what is sent to Pi is plain text anyway                                                                          |
| 5   | Diff rendering                                        | A light `DiffView` in the webview for reading; VS Code's native diff editor for real review                                                                    | Monaco in a webview costs megabytes                                                                                                                               |
| 6   | Session list and session tree                         | Native VS Code `TreeView`s, not webviews                                                                                                                       | Type-to-filter, keyboard navigation and context menus for free; separate ownership                                                                                |
| 7   | Extension dialogs (select / confirm / input / editor) | Inline cards in the dock above the composer. Native QuickPick only for actions the user started from VS Code                                                   | With a slow local model the request arrives while the user is elsewhere; a QuickPick steals focus and cancels on blur                                             |
| 8   | Delta batching                                        | The host flushes every 33–50 ms and sends nothing while the webview is hidden; it sends a fresh snapshot on show                                               | Enough for ≤ 100 tok/s. Messages to a hidden webview are not delivered reliably                                                                                   |
| 9   | Component library                                     | Our own small kit + `@base-ui/react` headless primitives. Not `@vscode-elements/elements`, not the archived `@vscode/webview-ui-toolkit`                       | One stack (React), full control over theming                                                                                                                      |
| 10  | Two webview bundles                                   | `chat` (sidebar view and editor tab share it) and `settings` (models / MCP / web search / permissions)                                                         | Different lifecycles and owners; shared chunks keep the cost low                                                                                                  |
| 11  | Window reload                                         | Reconnect only: the transcript is restored, a run that was in progress is shown as interrupted                                                                 | Keeping Pi alive across reloads needs a relay process; out of scope for v1                                                                                        |
| 12  | Editor context                                        | A selection is attached automatically (demoted to a suggestion when large); the active file is only a suggestion chip, sent as a path reference when turned on | Small context windows; nothing is injected silently                                                                                                               |

## 3. Stack

Everything below is already installed (see `package.json`); do not add dependencies without asking the integrator.

| Purpose             | Package                                                | Notes                                                                                                                    |
| ------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| UI                  | `react` / `react-dom` 19.3                             | Function components and hooks only                                                                                       |
| State               | `zustand` 5.1                                          | One vanilla store holding the `ChatSnapshot`; components subscribe with selectors                                        |
| Build               | `vite` 8.4 + `@vitejs/plugin-react` 6.3                | Entries `src/webview/chat/main.tsx` and `src/webview/settings/main.tsx`; output in `dist/webview/` with a Vite manifest  |
| Headless primitives | `@base-ui/react` 1.9                                   | Menu, Popover, Tooltip, Dialog, Tabs, Select, Collapsible                                                                |
| Markdown            | `marked` 18.4, `marked-cjk-friendly` 0.1, `remend` 1.5 | See §5. No `innerHTML`, so no sanitizer                                                                                  |
| Highlighting        | `shiki` 4.6                                            | Core + JavaScript regex engine (no WASM, CSP stays strict); languages loaded with dynamic `import()`; only closed fences |
| Math                | `katex` 0.19                                           | Lazy chunk, behind `renderMath`                                                                                          |
| Stick to bottom     | Own code in `transcript/scroll.ts`                     | `use-stick-to-bottom` 1.1 was planned but never used: paging needed helpers of our own (removed in 0.1.1)                |
| ANSI                | `anser` 2.3                                            | Map to `--vscode-terminal-ansi*`                                                                                         |
| Popup positioning   | `@floating-ui/dom` 1.8                                 | Caret-anchored mention and slash popups                                                                                  |
| Icons               | `@vscode/codicons` 0.0.46                              | CC-BY-4.0: attribution is generated into `THIRD_PARTY_NOTICES.md`                                                        |
| Localization        | `@vscode/l10n` 0.0.18                                  | See §13 for the mandatory call shape                                                                                     |
| Unit tests          | `vitest` 5.1 + `happy-dom` 21                          | DOM tests start with `// @vitest-environment happy-dom`                                                                  |
| UI tests            | `@playwright/test` 1.65, `@axe-core/playwright` 4.14   | Against the browser harness                                                                                              |

Host-side helpers that produce view-model data: `diff` 9 (line diffs) and `partial-json` 0.1 (lenient parsing of
streaming tool arguments). The webview does not need them.

Not installed, deliberately: Mermaid (deferred, §23), a virtual-scroll library (§2 row 3), `@testing-library/react`
(ask if you want it).

Styling is plain CSS (one file per component or CSS modules) using the tokens in `src/webview/ui/tokens.css`. No Tailwind,
no CSS-in-JS runtime.

## 4. Architecture

```
Pi events ──► host: SessionController ──► ChatSnapshot (authoritative)
                     │  applyDelta (shared)          │ snapshot on ready / show / resync
                     └────────── UiDelta batches ────┤ every 33–50 ms while visible
                                                     ▼
webview: platform/bridge ──► store (ChatSnapshot mirror, applyBatch) ──► React components
                 ▲                                                           │
                 └──────────────── intents (WebMsg) ◄────────────────────────┘
```

**State that lives in the snapshot** (host-owned): transcript rows, run phase, model, context usage, mode, queue,
approvals, extension dialogs and widgets, the plan card, the attachment tray, onboarding, slash commands, trust.

**State that lives only in the webview** (persisted with `vscode.setState`, debounced): the draft text and caret, which
cards the user expanded or collapsed (keyed by `RowId` / tool call id), the scroll anchor (`RowId` + pixel offset), the
selected approval in the dock, popup state, fetched bodies and image blobs (LRU).

**Flow of one keystroke-to-screen cycle**: the user presses Enter → `{ type: "intent", intent: { kind: "send", … } }` →
the host validates with `parseWebMsg`, performs it, and its effect comes back as deltas (a user row, a run phase change).
The webview does not optimistically add the user row; the host answers within a frame or two. The one exception is
clearing the draft, which happens immediately.

### 4.1 Store

```ts
interface ChatStore {
  snapshot: ChatSnapshot; // replaced by snapshot messages, advanced by applyBatch
  config: UiConfig; // from InitPayload, patched by "config" messages
  theme: ThemeKind;
  status: "connecting" | "live" | "resyncing";
  local: LocalUiState; // expansion overrides, density override, dock selection …
}
```

Rules:

- `platform/bridge` is the only module that calls `acquireVsCodeApi()` (exactly once) and `postMessage`.
- A `deltas` message is passed to `applyBatch`. `apply` → store the result. `duplicate` → ignore. `gap` → post
  `{ type: "resync", reason: "gap" }`, set `status: "resyncing"`, and ignore further batches until a snapshot arrives.
- Pass a reporter to `applyBatch`; any reported `DeltaIssue` → `resync` with reason `issue`.
- Components select the smallest slice they need. A row component subscribes to _its row object_; `applyDelta`
  guarantees that untouched rows keep their identity, so `React.memo` on row and block components is enough.
- Derived data (for example "tools in this turn") is computed in selectors or `useMemo`, never stored.

### 4.2 Requests

`platform/bridge` exposes `send(intent)` (fire-and-forget) and `request(intent)` (adds a `reqId`, returns a promise for
the typed `IntentReply<K>`, rejects with `ReplyError`). Requests time out after 30 s in the webview, except those the
host answers only when the work is done or the user has answered a modal question (`waitsForCompletion`: `!command`,
compaction, a `/command` sent as text, `rewind`). A failed request
shows a toast chosen by `ReplyError.code`; never show `ReplyError.message` to the user (it is raw log detail).

## 5. Markdown pipeline

1. `marked.lexer(text)` with GFM and the CJK-friendly extension → block tokens.
2. Each top-level block is a memoized React component keyed by the block's `raw` text plus a hash of the document's
   link reference definitions. While streaming, all blocks except the last keep their keys, so only the tail re-renders.
3. The **last** block of a block that is still streaming (`done: false`) is passed through `remend` first, which closes
   unfinished inline syntax (an open `**`, an open code span, a half-typed link) so text does not flicker between
   literal asterisks and bold.
4. Tokens are turned into React elements directly. `html` tokens are rendered as text. Links never navigate: they send
   `open.link` (or `open.file` for workspace paths).
5. Code fences: plain `<pre>` while the fence is open; Shiki highlighting after it closes (and for finished messages).
   Each code block has copy and "insert at cursor"/"open as file" affordances in its header.
6. Math: `$…$`, `$$…$$`, `\(…\)`, `\[…\]` are recognized by a small tokenizer extension and rendered by KaTeX from a lazy
   chunk when `config.renderMath` is on. A lone `$` followed by a digit and a space (prices) is not math.
7. Tables scroll horizontally inside their own container. Images in Markdown are rendered as link chips, never fetched
   (see §16).

Required test cases: `**強調。**次の文` renders bold at every prefix length while streaming; nested lists; a table that
arrives row by row; a fence that is open at the end of the stream; reference links defined after use.

## 6. Screens

### 6.1 Chat (sidebar view and editor tab, same bundle)

```
┌ Pi ──────────────────────── [+] [open in tab] [history] [...] ┐  view/title actions are native
│ auth refactor [rename]              branch 2/3  [tree]         │  session header
├───────────────────────────────────────────────────────────────┤
│ ▲ Load 120 earlier messages                                    │  paging sentinel
│ ┄ Compacted 48.2K→9.1K tok (threshold) ▸   earlier is out of context
│ ┌ You ───────────────────────────── ‹2/3› [...] ┐  sticky when pinPrompt
│ │ fix the token refresh in @src/auth.ts          │
│ └ [auth.ts] [selection L10-24]                   ┘
│ ▸ Thinking 12s · 318 tok  "first look at the refresh call…"
│ Here is the plan. (Markdown)
│ ▸ read  src/auth.ts:1-180            done 0.1s  ≈2.1K tok
│ ▾ edit  src/auth.ts  +12 −3          waiting for approval
│ │ 41 - const t = getToken()
│ │ 41 + const t = await refresh()
│ ▸ bash  $ npm test                   running 8s
├───────────────────────────────────────────────────────────────┤
│ Approval 1/2  edit src/auth.ts (+12 −3)        [D diff in editor]│  approval dock
│ [1 Allow once] [2 Allow for session] [3 Deny]                   │
│ Reason or instruction (Tab)…                                    │
├───────────────────────────────────────────────────────────────┤
│ Queue: [steer] also fix the tests [edit][x]   [later] PR text … │
│ (extension widget, aboveEditor)                                 │
│ ┌─────────────────────────────────────────────────────────┐   │
│ │ [auth.ts x] [image1 x]  (+ session.ts)   attachment tray │   │
│ │ Message…   @file  /command  !shell                       │   │
│ └─────────────────────────────────────────────────────────┘   │
│ [Ask ▾] [● qwen3-coder ▾] [thinking: medium ▾]          [Stop] │
│ ctx ▓▓▓▓▓░░░ 18.4K/32K 57%    generating 41 tok/s  TTFT 1.8s    │
│ (extension status) lint ok | mcp 3/3                            │
└───────────────────────────────────────────────────────────────┘
```

Layout notes:

- `init.location === "sidebar"` means a narrow column (as little as 280 px): the footer wraps to two lines, tool card
  metadata truncates in the middle, the dock buttons become icon + number.
- In an editor tab the transcript column is centered and limited by `config.maxContentWidth` when non-zero.
- The dock, queue strip, widgets and composer form one bottom region; the transcript scrolls above it.

Incognito chats (core.md §9.6) are editor tabs only, with `init.incognito === true`:

- The tab title is always "Incognito chat", never the first prompt. The session header shows an `Incognito` badge
  (`eye-closed`) whose tooltip says nothing is saved and that closing the tab or reloading the window ends the chat.
- The empty state is replaced by an explanation: what is not kept (session file, checkpoints on disk, log lines, Pi's
  temporary files), that closing, reloading or restarting Pi ends the conversation, and what still happens (the model
  server receives the conversation; Pi remembers the picked model as its default).
- The tree button and "Continue in Pi's terminal" are hidden; `/export` and `/tree` are not in the command list.
- The webview never calls `setState` and ignores `getState()`: the draft, scroll anchor and expansion state live in
  memory only. Two notices are specific to incognito: `incognitoRestartSkipped` and `incognitoRestarted`.

### 6.2 Activity bar container "Pi Atelier" (native TreeViews, host-owned)

```
▾ Sessions                        [+] [search] [refresh]
   ▾ Today
      ● auth refactor              running
      ○ update README              14:02 · 23 msg
   ▸ Yesterday (3)   ▸ Last 7 days (12)   ▸ Other projects
▾ Session tree                    [filter ▾] [reveal current]
   ▾ fix the token refresh
      ├ add tests too               #wip
      ▾ branch (2)
         ▾ A: await approach…       ◀ current
         │  └ fix the type error
         ▸ B: cache approach…       [summary]
   ┄ compaction (48.2K→9.1K)
▸ Models / MCP                    ● llama.cpp   ● mcp 3/3
```

- Linear stretches are siblings; only branch points nest (avoids deep indentation).
- Filters match Pi's `/tree`: default / no tools / user only / labeled / all.
- Labels show as the item description, summaries in the tooltip.
- Inline actions: navigate here, set label. Context menu: fork from here. Navigating asks "summarize / don't / with
  instructions" with a QuickPick (user-initiated, so native is right).
- In the chat, a user row at a branch point shows a `‹2/3›` pager (`UserRowVM.branch`) that sends `branch.switch`.

These views are implemented by the host lane in Wave 2; the webview only needs the pager and the `[tree]` button
(which sends `slash.run` with `tree`, focusing the native view).

### 6.3 Settings webview (separate entry, shared UI kit; Wave 2)

```
┌ Pi Atelier settings ─ [Models] [MCP] [Web search] [Permissions] [Advanced] ┐
│ Detected local servers                                   [Scan again]     │
│  ● llama.cpp  127.0.0.1:8080     2 models   [Add]                          │
│  ○ Ollama     127.0.0.1:11434    not running                               │
│ Configured models (~/.pi/agent/models.json)              [Open file]       │
│  name              ctx        output   think image default                 │
│  qwen3-coder-30b   [32768 ]   [8192]   [x]   [ ]   (●)  [Test] [Remove]    │
│  gemma-3-27b       [131072]   [8192]   [ ]   [x]   ( )  [Test] [Remove]    │
│  Test result: TTFT 1.8s · 41 tok/s                                         │
│ [!] 2 unsaved changes        [Review diff and save] [Discard]              │
└────────────────────────────────────────────────────────────────────────────┘
```

- These files are shared with the Pi CLI. Nothing is saved automatically: the user reviews the JSON diff, then saves.
- The host treats the page as untrusted input (security audit 2026-12-03, B-6, B-7): a payload holding the keys
  `__proto__`, `constructor` or `prototype` is refused, MCP server names are validated (`isSafeMcpName`), and the
  JSON editor refuses those keys in any path or value. Changes that run code or loosen the policy (`pi.path`,
  `pi.extraArgs`, turning off `checkpoints.enabled` or `guard.enabled`, `web.allowLocalFetch: always`, a new
  `web.searxngUrl`) are made only after a modal dialog in the host (`confirmPrivileged`); otherwise the intent fails
  with `cancelled`.
  An external change to the file shows a banner with reload / keep mine.
- MCP tab: server state, exposure (`direct` / `codemode` / `deferred` / `hidden`), per-tool overrides, reconnect,
  sign in. Show the context cost, for example "direct · 12 tools · about 3.4K tok per request".
- Web search tab: provider, API key (stored in VS Code SecretStorage, never shown again), connection test.
- Permissions tab: default mode, session and workspace allow rules, always-ask paths.
- Simple scalar settings stay in `contributes.configuration`; this view is for things that need structure.

The settings view's message contract is `src/shared/protocol/settings.ts` (owned by the services contracts).

### 6.4 Onboarding (inside the chat, plus a walkthrough)

`ChatSnapshot.onboarding` drives it. Kinds in `BLOCKING_ONBOARDING` replace the transcript with a full-panel empty
state; the others are banners above the composer and input stays enabled.

| Kind         | Presentation                                                | Actions (`onboarding.action`)                   |
| ------------ | ----------------------------------------------------------- | ----------------------------------------------- |
| `piMissing`  | Full panel: what was searched, how to install               | `openInstallGuide`, `pickPiPath`, `retryDetect` |
| `piTooOld`   | Full panel: found and required versions                     | `openInstallGuide`, `retryDetect`               |
| `noModel`    | Full panel: "set up a model", number of local servers found | `detectServers`, `openModelSettings`            |
| `crashed`    | Full panel with the stderr tail from `link.stderrTail`      | `process.restart` intent, `open.logs`           |
| `serverDown` | Banner: endpoint and raw error detail                       | `retryConnect`, `openModelSettings`, `dismiss`  |
| `untrusted`  | Banner: limited modes, project resources ignored            | `manageTrust`, `dismiss`                        |

`link.state === "crashed"` without onboarding (a single crash) shows a restart affordance in the footer.

## 7. Transcript

### 7.1 Rules

- **Nothing is cut.** A tool card has three views: rendered, raw arguments, raw result. Content over
  `UI_LIMITS.inlineBodyBytes` arrives as a `deferred` `BodyRef` and is fetched with `body.get` when the card is expanded.
  Deferral is a loading strategy, not truncation: say "Load 14 KB", never "truncated".
- **Token cost is visible.** Every tool result shows `≈N tok` (`ToolResultVM.estTokens`). With a 32K window, what filled
  the context is the most important debugging information.
- **Rows out of context are dimmed** (`inContext === false`), with the compaction divider explaining why.
- **Raw is one click away.** A user row has a "sent" toggle that shows `sentText` (the text after attachments were
  expanded) whenever it differs from `text`.
- **Say why instead of failing.** Rewind, fork, the branch pager and the label editor need an idle agent (the host
  refuses them during a run). While a run is active they stay visible and focusable but are `aria-disabled`, with
  "Not possible while the agent is running." as tooltip and description.

### 7.2 Density (`UiConfig.density`, cycled with a key, persisted with `pref.set`)

| Level      | Shows                                                                                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `focus`    | Prompts and answers. Tools collapse to one line per turn ("7 tool calls · ≈5.2K tok") that expands in place. Edits, errors and pending approvals are always shown |
| `standard` | One header line per tool. Open by default: edit / write diffs, failed tools, the tail of a running command                                                        |
| `verbose`  | Everything expanded. Custom messages with `display: false` appear with a "hidden, but sent to the model" badge. The system row is expanded                        |

A user's manual expand / collapse of a card overrides the density for that card (webview-local state).

### 7.3 Tool cards

Header: codicon by `ToolKind`, `title`, the detail, phase text, elapsed time (`t0`/`t1`), `≈estTokens`. The detail is
`meta` (raw: a path, a line range, `+12 −3`) until the result arrives; counts (`3 matches`, `exit 1`, `page 1/4`, a
script's `14 lines`) are written by the webview from `result.meta` in the user's language, with English plurals.
The host never sends them as text. Body by kind:

| Kind                   | Header example           | Body                                                                                                                                                       |
| ---------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`                 | `src/auth.ts` · `1-180`  | Highlighted code with line numbers from `preview` (`t: "code"`), or the result body. Truncation badge. Image results as thumbnails (`image.get`)           |
| `bash`                 | `$ npm test` · `exit 1`  | ANSI-rendered output. While running: the last 12 lines of `preview.tail`, auto-following. Failed: auto-expanded. Link to `fullOutputPath`                  |
| `edit` / `write`       | `src/auth.ts` · `+12 −3` | `DiffView` of `preview.diff`. "Provisional" hint while `final` is false. `userEdited` badge. Button: open native diff (`open.diff`)                        |
| `grep` / `find` / `ls` | pattern · `3 matches`    | Results grouped by file; `path:line` becomes a link (`open.file`). "Limit reached" badge from `meta.limitReached`. Falls back to raw text if parsing fails |
| `webSearch`            | query · `5 results`      | Result list; links go through the host. "External content" badge when `meta.untrusted`                                                                     |
| `webFetch`             | URL · `page 1/4`         | Collapsed text body, "External content" badge, final URL when it differs                                                                                   |
| `mcp`                  | `github › search_code`   | Arguments as a key/value table; result blocks: text, image, `json` tree, `resource` chips                                                                  |
| `codemode`             | first line · `14 lines`  | Script source + a timeline of `children`. When `childrenResultsPersisted === false` and a child has no result: "result was not saved"                      |
| `toolSearch` / `other` | tool name                | Generic JSON tree of arguments and result blocks                                                                                                           |

Phases (`ToolPhase`): `args` (arguments streaming; show the growing `argsText` or the provisional preview), `pending`,
`approval` (badge; the dock has the controls), `running` (spinner + elapsed), `done`, `error` (auto-expanded),
`denied` (who refused via `denied.by`, the user's feedback, and the exact text the model received in `denied.reason`),
`aborted`.

The tool lane owns a registry `kind → card component`; unknown kinds use the generic card. Cards never parse
`argsText` themselves: use `args`, `title`, `meta`, `file`, `preview` and `result.meta` from the view model.

### 7.4 Other rows and blocks

- **Thinking block**: collapsed by default (`config.thinking`): while streaming a two-line ticker of the tail; after:
  "Thinking 12s · 318 tok". `redacted` blocks say so.
- **Assistant footer** (after the last block of a finished row): model, input / output tokens, tok/s, TTFT. Status
  `length` offers "Continue" (sends a visible "continue" message); `error` shows the raw error and offers "Retry";
  `aborted` shows "Stopped".
- **Compaction / branch summary**: a divider row with before → after tokens, the reason, and the summary collapsed.
- **System row**: "System prompt and tools" with section sizes; the full text is a deferred body.
- **Notice row**: localized by `code` with `params`; `text` is shown verbatim below it.
- **Retry**: `run.retry` renders a banner above the composer with a countdown to `until` and a cancel button
  (`retry.abort`).
- **User bash row** (`!` commands): command, live `tail`, exit code, and a badge "in context" / "not in context"
  (`excluded`).
- **Custom row**: the extension's text as Markdown; hidden ones only in `verbose`.

## 8. Approvals

`ChatSnapshot.approvals` is rendered in the **approval dock**, pinned directly above the composer so it is visible
regardless of scroll position. The tool card in the transcript shows a "waiting for approval" badge and scrolls into
view when its approval becomes the selected one.

Keys (active only while focus is on the approval card or one of its controls; Enter and Tab only on the card itself):

| Key              | Action                                                                                     | Intent                     |
| ---------------- | ------------------------------------------------------------------------------------------ | -------------------------- |
| `1` or Enter     | Allow once                                                                                 | `approval.resolve` `allow` |
| `2`              | Allow and add the first suggested rule (the dock shows the rule text, e.g. "edit: src/**") | `allowRule` + `ruleId`     |
| `3` or Esc       | Deny                                                                                       | `deny`                     |
| Tab              | Focus the feedback field; Enter there denies with feedback                                 | `deny` + `feedback`        |
| Shift+`3`        | Deny and stop the run                                                                      | `denyAndStop`              |
| `D`              | Open the native diff editor                                                                | `approval.openDiff`        |
| `J` / `K` or ←/→ | Next / previous pending approval                                                           | —                          |

- Rule suggestions are rendered as `<tool>: <pattern>` with the match kind (`SuggestedRuleVM`); a menu lists the others.
- Several pending approvals show a `1/3` pager and, when two or more share a kind, "Allow all 2 edits"
  (`similar: true`). An approval with `parent` shows the parent call ("Called by codemode: const issues = …").
  The summary line (`+12 −3 · 2 hunks`) is built from `diff` in the webview.
- `reasons` explain why the policy asked (localized list: outside the workspace, shell syntax, destructive hint …).
- `stale: true` disables the allow buttons and shows "The file changed, recomputing…". A new `rev` replaces the diff.
- Nothing the user cannot see is allowed. A command (or a tool's arguments) scrolls inside a box of 12 lines; when it
  overflows, a note says it continues below, and allowing (buttons, `1`, `2`, Enter) waits until the user scrolled
  to its end or chose "Show all". A run of two or more blank lines in a command is shown as one marker line
  ("⋯ 7 empty lines ⋯") so it cannot push a later command down, and a command line with several simple commands
  says how many ("3 commands", as the policy splits them).
- Focus: the dock takes focus automatically only when the webview has focus **and the draft is empty**. Otherwise it
  pulses once, and `alt+a` (`ctrl+cmd+a` on macOS, `piAtelier.approval.focus`) moves focus. The host handles badges
  and notifications when the view is hidden.
- The keys never decide from anywhere else. A message the user clicked to read, a copy button or the empty composer
  may have focus while an approval waits, and a reflexive `1` or Esc there must not run a command or deny an edit.
  A decision key (`1`, `2`, `3`, Shift+`3`, or Esc in the empty composer) pressed away from the card only shows the
  "waiting for you" badge with the focus key and announces it politely.
- Native diff round trip: the editor title bar has Accept / Reject (host). Either place resolves the same approval;
  the host removes it from `approvals`, and the dock just follows the snapshot.

### 8.1 Mode picker

A pill at the bottom left shows `snapshot.mode`. Its menu lists `snapshot.modes` with one-line explanations:

| Mode          | Label            | Explanation                                                                    |
| ------------- | ---------------- | ------------------------------------------------------------------------------ |
| `ask`         | Ask              | Confirm edits (with a diff), shell commands and other tools that change things |
| `acceptEdits` | Auto-edit        | Edits inside the workspace run without asking                                  |
| `auto`        | Auto (Pi native) | Nothing asks. Shown in a warning color; first use asks once                    |
| `plan`        | Plan             | Read-only: explore and propose a plan                                          |

Shift+Tab in the composer's text field cycles modes (as in Claude Code). Pi's own Shift+Tab (cycle thinking) moves to
`alt+t` (`ctrl+cmd+t` on macOS). On the pill and everywhere else Shift+Tab keeps moving focus back. A switch to a mode
that asks less (plan → ask → auto-edit → auto) is announced assertively; one that asks more, politely. The notice row
for a mode change uses the picker's names (`modeLabel`).

### 8.2 Plan card

When `snapshot.plan` is set, the dock shows the plan card for the assistant row `plan.rowId`: the answer, a reply
field (sending calls `plan.resolve` `revise` with the text as `feedback`; Pi stays in plan mode), **Execute (ask)**,
**Execute (auto-edit)** and **Keep planning**. No extra tool is involved: the plan is the run's final answer. The
plan-mode instruction that Pi received is a visible `custom` row in the transcript.

A plan-mode answer often asks the user something instead of (or before) a plan. When its prose holds `?` or `？`
outside code and link targets (`asksUser` in `approval/planText.ts`, a guess that only changes the look), the card is
titled **Pi is asking you**, the reply field comes before the execute buttons, **Send answer** is the primary button,
and the field takes focus when the user is not typing elsewhere (nothing focused, or an empty composer). Otherwise
the card is **Plan ready** with **Execute (ask)** as the primary button and the reply field below it.

## 9. Composer

- **Editor**: a `<textarea>` that grows to a maximum height, with an absolutely positioned overlay that mirrors the
  text and colors `@path#L10-L20` references, a leading `/command`, and a leading `!` / `!!`. Backspace at the end of a
  reference removes the whole reference.
- **Send keys** (`config.sendKey`): `enter` → Enter sends, Shift+Enter newline; `modEnter` → Ctrl/Cmd+Enter sends.
  While running: the send key delivers per `config.enterWhileStreaming` (`steer` by default) and Alt+Enter does the
  other (`followUp`). Esc with an empty draft sends `abort`.
- **IME guard**: while `event.isComposing` is true or `keyCode === 229`, no key sends, navigates popups, or triggers
  dock shortcuts. This is a hard requirement with a Playwright test.
- **`@` mentions**: typing `@` opens a popup at the caret; the query goes to `mention.search` (debounced 80 ms). Files
  and folders insert `@relative/path` into the text and add a chip (`attach.add`). "Selection", "Problems" and
  "Terminal" add chips only; the host sends them without a label and the popup names them by `kind`. The text field
  is an editable combobox (`role="combobox"`, `aria-expanded`, `aria-activedescendant`; focus never leaves it), and the
  number of suggestions is announced politely when the list changes. While a new search runs, the previous results
  stay visible but Enter and Tab pick nothing (and send nothing): an item for an older query is never inserted.
- **Attachment tray** (`snapshot.tray`, host-owned): chips with state `on` are sent with the next message; `suggested`
  chips are dimmed with a `+` and turn on when clicked (`attach.set`). Each chip shows `≈estTokens` in its tooltip,
  and the same text is the chip control's `aria-describedby` (a tooltip is not read).
  The active file arrives as a suggestion; a selection arrives `on` (origin `auto`) unless it is large, in which case
  the host demotes it to a suggestion. `×` removes (`attach.remove`).
- **Images**: paste, or drop while holding Shift, sends `attach.addImage` (PNG / JPEG / GIF / WebP, at most 10 MB).
  When `model.vision` is false, warn before sending.
- **`/` commands**: a leading `/` opens the command popup from `snapshot.commands`. `source: "builtin"` runs with
  `slash.run`; everything else is sent as text with `send` (Pi executes extension commands, prompt templates and
  skills itself). `supported: false` entries are dimmed with the hint "Run this in Pi's terminal" and an action that
  sends `open.terminal`. Built-ins reimplemented by the host: `/new /resume /name /session /tree /fork /clone /compact
  /model /thinking /export /copy /mode /rewind /context /reload`.
- **`!` and `!!`**: a leading `!` switches the composer to shell style; sending calls `bash` (`!!` sets
  `excludeFromContext`).
- **Queue strip** (`snapshot.queue`): steering and follow-up items with edit (`queue.edit`) and remove
  (`queue.remove`). When the user aborts, the host returns queued text to the draft with a `setDraft` UI action.
- **Pickers**: mode (§8.1), model (`model.list` → searchable list with context window, vision, reasoning and local
  badges → `model.set`), thinking level (`model.thinkingLevels` → `thinking.set`; hidden when `model.reasoning` is false).
- **Draft persistence**: the draft and caret are saved with `setState` on every change (debounced) and restored on load.
  A `setDraft` UI action stashes the current draft and shows an "undo" toast. The toast stays until dismissed, and
  the composer shows the kept text with Restore and Discard until one is used; restoring keeps the replacing text in
  turn, so nothing typed is lost.

## 10. Local-LLM indicators (footer, `config.showPerf`)

- **Phase line** from `run.phase`: Connecting → Evaluating prompt (elapsed seconds) → Thinking → Generating → Running
  tool → Waiting for you → Compacting → Retrying in N s. Elapsed time is computed in the webview from `run.since`.
- **Speed**: `run.tokPerSec` with "≈" when `run.perfEstimated`; `run.ttftMs` as TTFT.
- **Health dot** from `model.health`: ok / down / loading / auth failed / unknown, with a tooltip.
- **Stall hint**: when `run.stalledSince` is set, "No response for 30 s. The local server may be busy." with a stop button.
  Its seconds tick, so it is not a live region; the stall is announced once, politely.
- **Context meter**: always visible when `context` is not null and usage ≥ `config.meterThreshold` (default 0).
  `tokens === null` (right after compaction) shows "—". Its popover has the numbers, "Compact now" (`compact`) and the
  auto-compaction toggle (`autoCompact.set`). Color shifts at 70 % and 90 %.

## 11. Extension UI

- **Dialogs** (`snapshot.dialogs`): inline cards in the dock, after approvals. `select` → option buttons (1–9 keys),
  `confirm` → Yes / No, `input` → single-line field, `editor` → multi-line field plus "Open in editor"
  (`dialog.openInEditor`). A `deadline` shows a countdown; when `expired` the card says "Timed out: Pi used its default"
  and only offers Dismiss (`dialog.cancel`). Pi never tells us a dialog closed, so the host manages `expired`. Nor
  does it say that it dropped a dialog when the run's signal was aborted: after an aborted run, the host closes the
  dialogs that run opened (answered `cancelled`, as Stop does).
  The countdown runs on the page's clock from the time left when the card appeared (`deadline - ts`, both host
  clock), so a host whose clock differs (Remote-SSH) cannot make a fresh dialog look expired. Esc cancels or
  dismisses from anywhere in the card (not during IME composition). A new dialog is announced assertively with its
  question and, when it has one, the seconds before Pi uses its default; the ticking countdown is not read out.
- **Notifications**: a `ui` message with a `toast` action → a toast above the composer. Warnings, errors and toasts
  with an action are sticky; only plain info toasts time out (6 s, paused on hover and focus).
- **Status** (`ext.statuses`): chips in the bottom strip, one per key.
- **Widgets** (`ext.widgets`): monospace, ANSI-rendered, collapsible blocks above or below the composer per `placement`.
- **Title** (`ext.title`): a subtitle in the session header.
- **Editor text**: `ui` action `setDraft` (stash + undo toast).

## 12. Restore, resync, paging

The protocol is specified at the top of `messages.ts`; the webview's side is:

1. Read `InitPayload` from the element `INIT_ELEMENT_ID`; configure localization and theme before the first render.
2. Restore local state with `getState()`; render the skeleton (header, composer with the saved draft).
3. Post `{ type: "ready", schema: UI_SCHEMA }`. Always expect a full snapshot in response.
4. On a snapshot: replace the store's snapshot; if `sessionKey` changed, drop local expansion state and bodies; restore
   the scroll anchor (row id + offset) or go to the bottom.
5. On `deltas`: §4.1.
6. Paging: a sentinel at the top triggers `rows.loadBefore` when it nears the viewport and `page.hasMoreBefore` is
   true. Rows arrive as a `rows.prepend` delta; preserve the visual position of the first previously visible row
   (measure before / after, or rely on scroll anchoring and verify with a test).
7. Bodies and images are fetched lazily (`body.get`, `image.get`) when they become visible, cached in an LRU, and images
   are shown through `blob:` URLs that are revoked on eviction.

Scrolling: stick to the bottom while the user is at the bottom; any upward scroll releases it and shows a "Jump to
latest" button. Sending a message re-engages it. Following also holds when the transcript's own viewport gets
shorter (the composer, queue, tray or dock grows below it).

## 13. Localization

Verified against the installed `@vscode/l10n-dev` 0.0.35 (`npx @vscode/l10n-dev export`): the extractor follows
**imports**, not names. It extracts only these shapes:

| Extracted                                                                       | Not extracted                                        |
| ------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `import * as vscode from "vscode"; vscode.l10n.t("…")`                          | a bare `t("…")`, however it is imported              |
| `import { l10n } from "vscode"; l10n.t("…")`                                    | `l10n.t("…")` where `l10n` comes from a local module |
| `import * as l10n from "@vscode/l10n"; l10n.t("…")` (works in `.ts` and `.tsx`) | `import { t } from "@vscode/l10n"; t("…")`           |
| the object form `l10n.t({ message, args, comment })`                            | wrappers and re-exports of any kind                  |

**Mandatory convention for the webview**:

```tsx
import * as l10n from "@vscode/l10n";

<button title={l10n.t("Stop the agent")}>{l10n.t("Stop")}</button>;
l10n.t("{0} tool calls", count);
l10n.t({ message: "Ask", comment: ["Name of an approval mode"] });
```

- Always a **string literal** as the first argument, with positional `{0}` placeholders. No template literals, no
  concatenation, no variables: the extractor cannot see them.
- Do **not** create a `t()` helper or re-export `l10n` from `src/webview/platform`. (`docs/TEAM.md` mentions a `t()`
  helper; this section supersedes it.)
- `platform/l10n.ts` only _configures_ the library once, before the first render:
  `l10n.config({ contents: init.l10n })` when `init.l10n` is not null. With no bundle, `l10n.t` returns the English source.
- The host passes `vscode.l10n.bundle` as `InitPayload.l10n`, so one `l10n/bundle.l10n.json` (exported from both
  `src/host` and `src/webview`) and one `l10n/bundle.l10n.ja.json` cover host and webview.
- Codes from the host (`NoticeCode`, `ApprovalReason`, `ToastCode`, `ReplyErrorCode`, `OnboardingKind`, `RunPhase`) are
  mapped to `l10n.t("…")` calls in the webview with a `switch`, so every string is a literal the extractor can find.
- Dates and numbers use `Intl` with `init.locale`. Set `<html lang>` from `init.locale`. Counts go through
  `format.integer` (`1,480`); line numbers and identifiers stay raw. A message timestamp is the time today and gets
  its date on earlier days (`formatTime`, with the page's clock as "now").
- English plurals: a count is one literal per form (`count === 1 ? l10n.t("1 match") : l10n.t("{0} matches", …)`);
  `platform/counts.ts` has the common nouns. Never `value(s)`.
- Japanese: half-width `?` and `( )` (no full-width `？` `（）`), one term per concept (後続 for follow-up, 差分 for
  diff, Web, エントリ), and です/ます in setting descriptions (a noun phrase alone is fine for a short value).
- Japanese typography: `line-break: strict; overflow-wrap: anywhere;` on prose; never rely on spaces for wrapping.
- Raw data is never translated: paths, commands, model output, provider errors, text from Pi extensions.
- Manifest strings (`contributes`) use `%key%` with `contrib/<area>.nls.json` and `.nls.ja.json`.

## 14. Accessibility

- The transcript is `role="feed"`; each message is an `article` with an accessible name (who, when). The feed is
  `aria-busy` only while older messages are being added, not for a whole run.
- Streaming text is **not** a live region. A separate visually hidden `aria-live="polite"` region announces coarse
  events (run started, tool started, finished); approval requests and blocking dialogs use `aria-live="assertive"`.
- Everything reachable by hover is reachable by focus (`:focus-within` shows the same controls). Messages use a roving
  tabindex; ↑/↓ move between them.
- Never color alone: diff lines carry `+` / `−`, statuses carry text or an icon with a label.
- Respect `vscode-reduce-motion` (no pulses, no smooth scrolling) and high-contrast themes (`--vscode-contrastBorder`
  on every bordered surface).
- Run axe over the state gallery in all four themes.

## 15. Theming

- `ui/tokens.css` maps `--pi-*` custom properties to `--vscode-*` variables (editor, sideBar, input, button, badge,
  `diffEditor.*`, `terminal.ansi*`, `textCodeBlock`, `focusBorder`, chat colors where they exist). Components use only
  `--pi-*` tokens, font variables (`--vscode-font-family`, `--vscode-editor-font-family`, sizes) and codicons.
- Theme kind comes from the body classes VS Code sets (`vscode-light`, `vscode-dark`, `vscode-high-contrast`,
  `vscode-high-contrast-light`) and from `InitPayload.theme` / `config` messages for the harness.
- Shiki uses `dark-plus` / `light-plus` / high-contrast themes switched by theme kind. Following the user's actual
  token colors is deferred.

## 16. Content Security Policy and safety

```
default-src 'none';
script-src 'nonce-<nonce>' <cspSource>;
style-src <cspSource> 'unsafe-inline';
font-src <cspSource>;
img-src <cspSource> data: blob:;
base-uri 'none';
form-action 'none';
```

- `'unsafe-inline'` for styles is needed by KaTeX and by inline `style` positioning. No inline scripts, no inline
  event handlers, no `eval`.
- **No remote images.** `https:` is not in `img-src`: a prompt-injected Markdown image URL could leak data through its
  query string. Remote images render as link chips.
- **Links never navigate the webview.** Every link sends an intent; the host checks the scheme.
- `enableCommandUris` is off. `localResourceRoots` is `dist/webview` only.
- Never use `dangerouslySetInnerHTML` (KaTeX output is the single reviewed exception, with `trust: false`).
- The init payload is embedded with `serializeInit`, which escapes `<`, `>`, `&` and the Unicode line separators.

## 17. Contributes proposal

Namespace `piAtelier`. The host lanes own the manifest fragments (`contrib/*.json`); this is the specification.
`engines.vscode` is `^1.100.0`. The secondary side bar became a contribution target in VS Code 1.106, so the chat view
is contributed twice and a context key picks one.

**Context keys** (set by the host): `piAtelier.chatInPrimary` (true on VS Code < 1.106, or when the user prefers the
primary side bar), `piAtelier.chatFocused`, `piAtelier.approvalPending`, `piAtelier.viewingProposedDiff`,
`piAtelier.hasSession`, `piAtelier.running`, `piAtelier.piFound`, `piAtelier.modelConfigured`.

**viewsContainers**

- `secondarySidebar`: `piAtelier-chat` (title "Pi Atelier", icon). Ignored by VS Code < 1.106; its view is then hidden
  by the `when` clause below.
- `activitybar`: `piAtelier` (title "Pi Atelier", icon).

**views**

| Container        | View id                 | Type            | when                       |
| ---------------- | ----------------------- | --------------- | -------------------------- |
| `piAtelier-chat` | `piAtelier.chat`        | webview         | `!piAtelier.chatInPrimary` |
| `piAtelier`      | `piAtelier.chatPrimary` | webview         | `piAtelier.chatInPrimary`  |
| `piAtelier`      | `piAtelier.sessions`    | tree            | —                          |
| `piAtelier`      | `piAtelier.tree`        | tree            | `piAtelier.hasSession`     |
| `piAtelier`      | `piAtelier.status`      | tree, collapsed | —                          |

`viewsWelcome` for `piAtelier.sessions` when empty or when Pi is missing. Editor tabs use a `WebviewPanel` with view
type `piAtelier.chatPanel` (serializer registered; `retainContextWhenHidden: true`; `enableFindWidget: true`).
`activationEvents`: `onWebviewPanel:piAtelier.chatPanel`, `onStartupFinished`.

**commands** (category "Pi Atelier"; ids are `piAtelier.<name>`)

- Open: `openInSidebar`, `openInEditor`, `newSession`, `newIncognitoSession`, `focusInput`, `openInTerminal`
- Context: `addSelectionToChat`, `addFileToChat`, `addTerminalSelectionToChat`, `fixWithPi` (code action)
- Run: `abort`, `cycleMode`, `setMode`, `selectModel`, `cycleThinkingLevel`, `compact`, `cycleDensity`,
  `showContextInspector`
- Approval: `approval.focus`, `approval.acceptDiff`, `approval.rejectDiff`
- Sessions: `sessions.refresh`, `sessions.search`, `sessions.open`, `sessions.openInNewTab`, `sessions.rename`,
  `sessions.delete`, `sessions.fork`, `sessions.clone`, `sessions.exportHtml`
- Tree: `tree.navigate`, `tree.forkFromHere`, `tree.setLabel`, `tree.setFilter`, `tree.revealCurrent`, `rewind`
- Manage: `openSettings`, `manageModels`, `manageMcp`, `setWebSearchKey`, `detectLocalServers`, `showLogs`,
  `openWalkthrough`, `restartPi`
- Message context menu: `msg.copy`, `msg.copyMarkdown`, `msg.forkFromHere`, `msg.rewindCode`, `msg.setLabel`

**keybindings** (avoiding Claude Code's `alt+k`, `cmd+escape`, `cmd+shift+escape`, `ctrl+alt+f`)

| Command                                         | Key                                           | when                                                                |
| ----------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------- |
| `focusInput` (toggles focus back to the editor) | `alt+p`, mac `ctrl+cmd+p`                     | —                                                                   |
| `openInEditor`                                  | `alt+shift+p`, mac `ctrl+shift+cmd+p`         | —                                                                   |
| `addSelectionToChat`                            | `alt+l`, mac `ctrl+cmd+l`                     | `editorTextFocus`                                                   |
| `cycleDensity`                                  | mac `ctrl+o`, others `ctrl+alt+o`             | `piAtelier.chatFocused`                                             |
| `cycleThinkingLevel`                            | `alt+t`, mac `ctrl+cmd+t`                     | `piAtelier.chatFocused`                                             |
| `approval.focus`                                | `alt+a`, mac `ctrl+cmd+a`                     | `piAtelier.approvalPending`                                         |
| `approval.acceptDiff` / `approval.rejectDiff`   | `ctrl/cmd+enter` / `ctrl/cmd+shift+backspace` | `piAtelier.viewingProposedDiff`                                     |
| `newSession`                                    | `ctrl/cmd+n`                                  | `piAtelier.chatFocused && config.piAtelier.chat.newSessionShortcut` |
| `newIncognitoSession`                           | `ctrl/cmd+shift+n`                            | `piAtelier.chatFocused && config.piAtelier.chat.newSessionShortcut` |

macOS never gets an Option+letter chord. VS Code dispatches keybindings by key code, so Option+L would take the key
away from text on a German Mac (where it types `@`), and Option+L / Option+A from Polish Pro (`ł`, `ą`). Control+Command
types nothing, is not used by VS Code's macOS defaults for these letters, and leaves Control+Option to VoiceOver.
The page's hints read the chords from `platform/keybindings.ts`, which a test keeps in step with `contrib/`.

Enter, Alt+Enter, Esc, Shift+Tab, `1`/`2`/`3`, `D`, `J`/`K` are handled in the webview's DOM, not as VS Code
keybindings. A VS Code keybinding also fires while a webview has focus, so anything bound globally must live in
`contributes`, and the webview must not handle the same chord again.

**menus**

- `editor/context`: `addSelectionToChat`
- `editor/title`: `openInEditor`; `approval.acceptDiff` / `approval.rejectDiff` when `resourceScheme == pia-diff`
- `explorer/context`, `scm/resourceState/context`: `addFileToChat`
- `terminal/context`: `addTerminalSelectionToChat`
- `view/title`: chat → new, open in editor, history, overflow; sessions → new, search, refresh; tree → filter, reveal
- `view/item/context`: inline and context actions for sessions and tree items
- `webview/context`: message actions, selected with `data-vscode-context` (`{"webviewSection":"userMessage"}` or
  `"assistantMessage"`, plus `rowId`, and `"preventDefaultContextMenuItems": true`)
- `commandPalette`: context-only commands hidden with `when: false`

**configuration** (`piAtelier.*`)

| Key                              | Type / values                                | Default            |
| -------------------------------- | -------------------------------------------- | ------------------ |
| `pi.path`                        | string (machine scope)                       | `""` (auto-detect) |
| `pi.extraArgs`                   | string[] (machine scope)                     | `[]`               |
| `pi.env`                         | object (machine scope)                       | `{}`               |
| `approval.defaultMode`           | `ask` \| `acceptEdits` \| `auto` \| `plan`   | `ask`              |
| `approval.openDiffInEditor`      | `never` \| `onRequest` \| `always`           | `onRequest`        |
| `approval.notifyWhenHidden`      | boolean                                      | `true`             |
| `chat.preferredLocation`         | `secondary` \| `primary` \| `editor`         | `secondary`        |
| `chat.density`                   | `focus` \| `standard` \| `verbose`           | `standard`         |
| `chat.thinking`                  | `collapsed` \| `preview` \| `expanded`       | `collapsed`        |
| `chat.sendKey`                   | `enter` \| `modEnter`                        | `enter`            |
| `chat.enterWhileStreaming`       | `steer` \| `followUp`                        | `steer`            |
| `chat.pinPrompt`                 | boolean                                      | `true`             |
| `chat.renderMath`                | boolean                                      | `true`             |
| `chat.renderMermaid`             | `off` \| `onClick` \| `auto`                 | `off`              |
| `chat.maxContentWidth`           | number (px, 0 = unlimited)                   | `0`                |
| `chat.showTimestamps`            | boolean                                      | `false`            |
| `chat.newSessionShortcut`        | boolean                                      | `false`            |
| `context.attachSelection`        | `off` \| `suggest` \| `auto`                 | `auto`             |
| `context.attachActiveFile`       | `off` \| `suggest` \| `auto`                 | `suggest`          |
| `context.selectionAutoMaxTokens` | number: larger selections become suggestions | `2000`             |
| `context.meterThreshold`         | number (percent)                             | `0`                |
| `context.respectGitIgnore`       | boolean                                      | `true`             |
| `local.showPerf`                 | boolean                                      | `true`             |
| `local.autoDetectServers`        | boolean                                      | `true`             |
| `local.healthCheckIntervalSec`   | number (0 = only on demand)                  | `0`                |
| `webSearch.provider`             | `brave` \| `tavily` \| `exa` \| `searxng`    | `brave`            |
| `checkpoints.enabled`            | boolean                                      | `true`             |

The `chat.*`, `local.showPerf` and `context.meterThreshold` values reach the webview as `UiConfig`.

**walkthrough** `piAtelier.gettingStarted`: (1) get Pi (`onContext:piAtelier.piFound`), (2) set up a model
(`onContext:piAtelier.modelConfigured`), (3) open the chat (`onView:piAtelier.chat`), (4) choose an approval mode
(`onCommand:piAtelier.setMode`), (5) web search and MCP, (6) tree and rewind (`onView:piAtelier.tree`). All text is
`%nls%`; media is SVG with alt text.

## 18. Directory layout and ownership

```
src/webview/
  platform/    bridge (real + mock), store, l10n config, persisted local state, key handling, announcer
  ui/          tokens.css, Button, IconButton, Menu, Popover, Tooltip, Collapsible, Tabs, Codicon, Toast, Badge, Spinner
  chat/        main.tsx, App, SessionHeader, Footer (phase line, perf, meter host), Onboarding, layout CSS
  markdown/    block splitter, renderer, CodeBlock, highlighter, math (lazy)
  transcript/  MessageList (paging, follow, anchor), rows/* (User, Assistant, Thinking, Compaction, System, Notice,
               UserBash, Custom), density logic
  tools/       ToolCard, registry, cards/{Read,Bash,EditWrite,Search,Web,Mcp,Codemode,Generic}, DiffView, Terminal,
               BodyLoader
  approval/    ApprovalDock, PlanCard, ModePicker, ExtDialogCard, Toasts, Widgets, StatusStrip, RetryBanner
  composer/    Composer, MentionPopup, SlashPopup, AttachmentTray, QueueStrip, ModelPicker, ThinkingPicker,
               ContextMeter, PerfBadge
  settings/    main.tsx, tabs/{Models,Mcp,WebSearch,Permissions,Advanced}
  harness/     index.html, mock host, scenario player, /gallery
```

| Wave | Lane           | Owns                                    |
| ---- | -------------- | --------------------------------------- |
| 1    | (4) shell      | `platform/`, `ui/`, `chat/`, `harness/` |
| 1    | (5) transcript | `markdown/`, `transcript/`              |
| 1    | (6) tools      | `tools/`                                |
| 1    | (7) composer   | `composer/`                             |
| 1    | (8) approval   | `approval/`                             |
| 2    | settings       | `settings/`                             |

Seams between lanes (so parallel work composes):

- Lane 4 publishes, on day one, the store hooks (`useSnapshot(selector)`, `useConfig()`, `useLocalUi()`),
  `send` / `request`, and the `ui/` kit. Other lanes import only from `platform/` and `ui/`.
- `chat/App.tsx` composes `<MessageList/>` (lane 5), `<ApprovalDock/>`, `<Widgets/>`, `<StatusStrip/>`, `<Toasts/>`
  (lane 8) and `<Composer/>` (lane 7) by importing each lane's `index.ts`. Until a lane delivers, lane 4 renders a
  placeholder for that slot.
- Lane 5 renders a tool block as `<ToolCard call={…} rowId={…}/>` from `tools/index.ts` (lane 6), and Markdown as
  `<Markdown text streaming/>`. Lane 6 uses `<Markdown/>` and `<CodeBlock/>` from lane 5.
- The footer (lane 4) hosts `<ModePicker/>` (lane 8) and `<ModelPicker/>`, `<ThinkingPicker/>`, `<ContextMeter/>`,
  `<PerfBadge/>` (lane 7).

Each lane exports its public components from an `index.ts`; nothing else is imported across lanes.

## 19. Development harness

`npm run dev:webview` serves `src/webview/harness/index.html` with Vite.

- The harness mounts the real `<App/>` with a **mock host** behind `platform/bridge`: it answers `ready` with a
  scenario's `initial` snapshot and replays `scenarioBatches(scenario)` on a timer (with pause, step and speed controls).
  Intents are logged and get canned replies (`body.get` returns sample text, `image.get` a generated PNG,
  `mention.search` a fixed file list).
- `/gallery` renders every scenario at its final state (and selected intermediate times via `snapshotAt`) as a grid,
  for visual review and for the axe / screenshot tests.
- Controls: theme (four CSS-variable dumps captured from a real VS Code webview, stored under `harness/themes/`),
  locale (en / ja with a test bundle), width (280 / 420 / 900 px), density, tok/s.
- No Storybook.

All fixtures live in `src/shared/protocol/fixtures/`. If you need a state that no scenario covers, describe it in your
report; do not fork the fixtures inside your lane.

## 20. Tests

- **Vitest**: block splitting (incremental result equals full render), `remend` integration and the CJK cases, ANSI
  mapping, mention and slash parsing, the IME guard as a pure function, key-to-intent mapping of the dock, the store's
  batch handling (gap → resync, duplicate ignored, issue → resync).
- **Playwright on the harness**: follow / release / jump to latest; anchor stability on `rows.prepend`; approval by
  keyboard, several approvals, focus rules with a non-empty draft; IME composition with Enter (via CDP
  `Input.imeSetComposition`); queue editing; dialog expiry; density cycling; axe on the gallery; screenshots in four
  themes × en / ja.
- **VS Code integration** (`@vscode/test-electron`, host lanes): no CSP violations in a real webview, panel serializer
  restore.

## 21. Performance budgets

| Item                                         | Budget                           |
| -------------------------------------------- | -------------------------------- |
| Chat entry JS (without lazy chunks)          | ≤ 250 kB gzipped                 |
| All webview assets                           | ≤ 6 MB                           |
| Skeleton paint / snapshot render             | < 100 ms / < 300 ms              |
| One flush at 100 tok/s with 500 rows mounted | p95 ≤ 8 ms, no task over 50 ms   |
| Keystroke to paint while streaming           | < 16 ms                          |
| Heap with a 2000-row session                 | ≤ 150 MB                         |
| Delta batch / snapshot size                  | ≤ 64 kB / ≤ 512 kB (`UI_LIMITS`) |

Techniques: memoized rows and blocks (free thanks to structural sharing), `content-visibility: auto` with
`contain-intrinsic-size` on finished rows, tail-only Markdown re-parse, lazy Shiki languages and KaTeX, lazy bodies and
images, no layout reads in render.

## 22. Risks to settle first (lane 4 spikes, before other lanes depend on them)

1. Scrolling with 2000 rows: `content-visibility` + sticky pinned prompt + scroll anchoring on prepend. If it fails the
   budgets, switch `MessageList` to `@tanstack/react-virtual` (ask for the dependency).
2. Textarea overlay alignment with IME composition and wrapped long lines.
3. Shiki's JavaScript regex engine under the CSP above, with dynamic language imports resolving relative to the bundle
   (`base: "./"` in the Vite config).
4. A VS Code keybinding and a DOM key handler both firing for the same chord.
5. Drag and drop into a webview (Shift is required; verify per platform).

## 23. Deferred (not v1)

Mermaid rendering; inline chips inside the text (would need CodeMirror 6); hunk-level accept / reject in the webview
(the native diff editor's "revert block" covers it); editing the proposal in the webview; a graph overlay for the
session tree; symbol mentions; following the user's token colors in code blocks; continuing a run across a window reload.
