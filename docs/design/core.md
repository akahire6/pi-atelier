# Core design: the extension host and the bridge

> **About this document.** It was written for the AI agents before the code was (see [docs/TEAM.md](../TEAM.md)) and is
> kept as the record of what they were asked to build. Process notes in it, such as "Wave 0", "frozen" contracts, the
> integrator and **(unverified)** research claims, are historical. Where it and the code differ, the code, the
> [README](../../README.md) and [docs/RELEASING.md](../RELEASING.md) are current.

This document is the design for everything between VS Code and the Pi process: starting Pi, talking to
it, approving tool calls, showing diffs before files are written, checkpoints and rewind, plan mode,
and session management. It is written for implementers who have not seen the design discussion.

Read `docs/TEAM.md` first. The webview and the model/MCP/web-tool services have their own documents
(`docs/design/webview.md`, `docs/design/services.md`).

## How to read the evidence tags

Every non-obvious claim about Pi carries one of these tags.

| Tag          | Meaning                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------- |
| **[live]**   | Observed against a real Pi 1.0.2 process (`--mode rpc --no-session --offline`, no model calls) |
| **[code]**   | Read in Pi's shipped source, not executed. The file and lines are given                        |
| **[doc]**    | Stated in Pi's own documentation                                                               |
| **[design]** | Our decision. Not a fact about Pi                                                              |
| **[guess]**  | Unverified assumption. Treat with suspicion                                                    |

Paths are relative to the repository root. Abbreviations used below:

- `PI` = `node_modules/@earendil-works/pi-coding-agent`
- `CORE` = `node_modules/@earendil-works/pi-agent-core/dist`
- `AI` = `node_modules/@earendil-works/pi-ai/dist`

Line numbers are for Pi 1.0.2, the pinned devDependency and the lowest version we support.
Section 13 lists what must be confirmed by the first integration tests before anyone builds on it.

---

## 1. Where this design departs from the obvious approach

| #   | Obvious approach                                               | What we do instead                                                                                                                                                          | Why                                                                                                                                                                        |
| --- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Put the JSON payload of a bridge request in the dialog `title` | The title is a short readable line; the payload goes in `placeholder`. One-way messages use `setStatus`. Read-only tools are allowed inside the bridge without a round trip | Pi announces every dialog title to all extensions through `ui_prompt_start` **[code]** `PI/dist/core/extensions/runner.js:369-399`. `setStatus` is not wrapped that way    |
| 2   | Recompute an edit's result in the host                         | The bridge dry-runs Pi's own edit tool                                                                                                                                      | The matching functions are private, but `createEditToolDefinition(cwd, { operations })` is public **[code]** `PI/dist/index.d.ts:26`, `PI/dist/core/tools/edit.d.ts:29-41` |
| 3   | Store checkpoints in the session file, keyed by entry id       | A host-side journal per workspace, joined to the session tree by `(sessionId, toolCallId)`                                                                                  | The working tree is one physical resource shared by every branch and every session                                                                                         |
| 4   | Plan mode removes the write tools with `setActiveTools`        | By default plan mode only gates. Hiding tools is opt-in                                                                                                                     | Removing a tool rewrites the leading system message and the tool declarations **[code]** `AI/utils/transcript.js:96-104`, which invalidates llama.cpp's prompt cache       |
| 5   | The host owns the conversation state                           | Pi's session entries are the source of truth for the conversation. The host owns only approvals, mode and checkpoints                                                       | `get_entries(since)` returns the full history with a durable cursor **[doc]** `PI/docs/rpc-commands.md`                                                                    |
| 6   | Assume starting an RPC process costs over a second             | It costs 0.40–0.54 s here                                                                                                                                                   | **[live]**                                                                                                                                                                 |

Three facts that the rest of the design depends on:

- **Tool-call hooks run one at a time, even for a parallel batch, and nothing executes until every hook
  in the batch has returned.** **[code]** `CORE/agent-loop.js:411-453` (`executeToolCallsParallel`: the `for`
  loop awaits `prepareToolCall` for each call, pushes the execution as a closure, and only then runs the
  closures with `Promise.all`). `tool_execution_start` is emitted before the hook for that call
  (`:418` before `:499-505`), so the UI knows the call id and arguments before the approval request arrives.
- **A hook that waits without honoring the abort signal makes `abort` hang.** `abort()` awaits
  `waitForIdle()` **[code]** `PI/dist/core/agent-session.js:1873-1884`. Our gate always passes `ctx.signal`.
- **A bridge that fails to load stops Pi at startup (fail-closed), but a bridge that disappears on
  reload does not (fail-open).** See section 4.7.

---

## 2. Architecture

```
VS Code extension host (src/host, CommonJS)                Pi child process (the user's own pi)
┌──────────────────────────────────────────────┐          ┌────────────────────────────────────────┐
│ PiSupervisor ── stdin/stdout JSONL ──────────┼──────────┤ pi --mode rpc … -e bridge.mjs          │
│   RpcClient (ids, timeouts)                  │          │                 -e web.mjs -e guard.mjs│
│ HostBridge ◄── in-band bridge protocol ──────┼──────────┤ bridge extension (src/pi-extensions/   │
│ ApprovalEngine · DiffService · Checkpoints   │          │   bridge): gate, plan, tree ops, trust │
│ SessionController → ChatSnapshot + UiDelta   │          └────────────────────────────────────────┘
│ SessionIndex (reads session JSONL directly)  │
└───────────────┬──────────────────────────────┘
                │ postMessage: snapshot + deltas (33 ms batches)
        Webview (src/webview)
```

One Pi process per live chat session. Pi itself is never bundled: we run the `pi` the user installed, so
`~/.pi/agent` (settings, auth, models, sessions) is shared with the CLI unchanged.

### Module map

| Path                                                        | Contents                                                                                                                                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/protocol/pi-rpc.ts`                             | RPC wire types, type guards, `classifyRecord`                                                                                                                               |
| `src/shared/protocol/jsonl.ts`                              | `JsonlDecoder`, `encodeJsonLine`                                                                                                                                            |
| `src/shared/protocol/bridge.ts`                             | Bridge protocol v1: types, encode/parse, constants                                                                                                                          |
| `src/shared/protocol/{viewmodel,delta,intents,messages}.ts` | Host ↔ webview contract (see `webview.md`)                                                                                                                                  |
| `src/shared/approval.ts`, `src/shared/checkpoint.ts`        | Approval and checkpoint types and pure functions                                                                                                                            |
| `src/host/pi/`                                              | `locator` (find the binary), `shellEnv` (login-shell environment), `transport` (spawn, framing, backpressure), `rpcClient` (correlation), `supervisor` (lifecycle, restart) |
| `src/host/bridge/`                                          | `hostBridge`: recognizes bridge records, sends ops, awaits results                                                                                                          |
| `src/pi-extensions/bridge/`                                 | `index` (wiring), `gate` (tool_call hook), `preview` (edit dry-run), `commands` (`/pia` ops), `plan`                                                                        |
| `src/host/approval/`                                        | `classify`, `policy`, `rules`, `bashParse`, `engine`                                                                                                                        |
| `src/host/diff/`                                            | Virtual documents (`pia-diff` scheme), native diff editor                                                                                                                   |
| `src/host/checkpoint/`                                      | Blob store, journal, restore planner                                                                                                                                        |
| `src/host/session/`                                         | `sessionController` (state machine), `transcript` (entries + live tail → view model), `sessionIndex`, `sessionRegistry`, `trust`                                            |
| `src/host/views/`                                           | Webview providers, native tree views (sessions, session tree)                                                                                                               |
| `src/host/ide/`                                             | Mentions, "add to chat", active file and selection chips. Selections attach automatically; the active file is only suggested                                                |
| `src/host/services/`                                        | Models, MCP, secrets (see `services.md`)                                                                                                                                    |

Keep `vscode` imports in thin adapter files. Logic takes its dependencies as arguments so it runs under Vitest.

---

## 3. Connecting to Pi

### 3.1 Decision: an RPC child process

| Option                                           | Verdict    | Reason                                                                                                                                                                                     |
| ------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pi SDK inside the extension host                 | Rejected   | We would have to bundle Pi. A different Pi version than the CLI would touch `~/.pi/agent` (session migration rewrites files). It can block the extension host and gives no crash isolation |
| Pi SDK in a process we fork                      | Rejected   | Nothing guarantees the user's install is importable JavaScript (single-binary distributions exist). The dependency surface is much wider than the documented RPC protocol                  |
| **RPC child process + bundled bridge extension** | **Chosen** | Works with any distribution of Pi. The gaps in RPC are filled through the public extension API. The RPC protocol is identical in 1.0.2 and 1.7.0                                           |

Minimum supported Pi: **1.0.2** (`MIN_PI_VERSION` in `src/host/extension.ts`, the pinned devDependency and the lowest
version the test matrix runs; `npm run test:pi-compat` covers 1.0.2 → latest). `disposition` on prompt responses and
`parentToolCallId` first appear in 0.99.0 **[code]** `PI/CHANGELOG.md`. Gate features by version (`pi --version`) and
by the bridge's `caps`.

### 3.2 Decision: the bridge is in-band

The bridge extension and the host need to exchange structured messages (approval requests, tree
navigation, reload). They use the existing RPC stream rather than a second channel.

| Aspect                                       | In-band (chosen)                                             | Side channel (socket or named pipe)                                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows, Remote, Pi in a container           | Works wherever stdio works                                   | Pipe names, socket paths and mounts need per-platform handling                                                                                     |
| Ordering relative to session events          | One stream, total order                                      | Two streams race                                                                                                                                   |
| Lifecycle                                    | Same as the process                                          | Reconnect on every reload and session switch. Pi's guidance is not to open sockets in an extension factory **[doc]** `PI/docs/extensions.md:58-59` |
| Adding a relay later (survive window reload) | Relay one stdio pair                                         | Relay two channels                                                                                                                                 |
| Cost                                         | Each request triggers `ui_prompt_start` for other extensions | None                                                                                                                                               |

### 3.3 Command line and environment

```
pi --mode rpc
   [--session <path|id> | --session-id <id> | --no-session]
   [--approve | --no-approve]                 # see 10.4, project trust
   -e <ext dir>/bridge.mjs -e <ext dir>/web.mjs -e <ext dir>/guard.mjs
```

- `<ext dir>` is **not** the extension's install folder. Copy `dist/pi-extensions/` to
  `globalStorage/pi-ext/<content hash>/` and pass that path (section 4.7 explains why).
- `guard.mjs` goes last so its `tool_result` handler sees the final result.
- Do not pass `--no-extensions`: the user's own extensions and skills must keep working.
- The scaffold emits `.mjs` files, and Pi loads them through `-e` **[live]**.
- Environment added by the host: `PIA_BRIDGE_TOKEN` (random, per process), optionally
  `PIA_PROJECT_TRUST` (`yes` or `no`). Names come from `BRIDGE_ENV` in `src/shared/protocol/bridge.ts`.
  The bridge reads them once, keeps them on `globalThis` (to survive reload) and deletes them from
  `process.env` so that `bash` tool children do not inherit them.

### 3.4 Framing and correlation

- stdin and stdout carry one JSON object per LF-terminated line. Split on LF only: U+2028 and U+2029 are
  legal inside JSON strings, which rules out Node's `readline` **[doc]** `PI/docs/rpc.md`. Use
  `JsonlDecoder` from `src/shared/protocol/jsonl.ts`: it works on bytes, so chunk boundaries inside a
  multi-byte character are harmless, and it reports an oversized record instead of growing without bound.
  On `overflow` (default 256 MiB) the record is skipped and the session goes on; when it was a response (its
  first bytes name the `id`), the request it answers fails at once instead of waiting for a deadline. When the
  transcript cannot be loaded (`get_entries` failed, too large or otherwise), the chat says so with a `loadFailed`
  notice that carries the error.
- stderr is diagnostics only. Never parse it as protocol. Keep its tail for crash reports.
- Read stdout continuously (Pi honors backpressure and stalls if nobody reads). Honor `drain` on stdin.
- Give every command an `id`. Responses are not ordered **[live]**. Use `classifyRecord` to sort each
  stdout record into response, extension UI request, or session event.
- Pi handles each stdin line concurrently, so `get_state`, `abort` and dialog answers are accepted while
  dialogs are pending **[live]** (two pending dialogs, `get_state` still answered; out-of-order answers
  and answers with an unknown id are harmless) **[code]** `PI/dist/modes/rpc/rpc-mode.js:602-626`.

### 3.5 Prompt lifecycle

- A successful `prompt` response means _accepted_, not _finished_. `data.disposition` is `started`,
  `queued`, or `handled` **[doc]**. Completion is the `agent_settled` event. `agent_end` is not enough:
  retries, overflow recovery, compaction and queued messages can follow it.
- While the agent is streaming, `prompt` requires `streamingBehavior` (`steer` or `followUp`), otherwise
  the command fails **[doc]**.
- An extension command (`/name args`) sent as a prompt runs immediately, even while streaming. Its
  response has `disposition: "handled"` and arrives **after** the command handler finishes; nothing is
  added to the session **[live]**. Arguments arrive byte-for-byte, including Japanese text, repeated
  spaces and quotes **[live]**.
- To stop: answer every pending dialog with `cancelled`, send `clear_queue` (restore the returned text
  into the editor), then `abort`. `abort` answers only once the session is idle **[doc]**.

### 3.6 What RPC cannot do

No command exists for: listing sessions, moving within the session tree, reloading resources, listing or
changing active tools, managing MCP servers **[code]** `PI/dist/modes/rpc/rpc-types.d.ts`. The bridge
covers tree navigation, reload, model refresh and active tools (section 4.3). Session listing is done by
reading the session directory (section 9).

### 3.7 Other measured facts

| Fact                                                                                                   | Tag    |
| ------------------------------------------------------------------------------------------------------ | ------ |
| RPC process start to first response: 0.40–0.54 s                                                       | [live] |
| Idle RSS of one Pi process: about 115 MB                                                               | [live] |
| Round trip of a 4 MB dialog value: 77 ms                                                               | [live] |
| Closing stdin makes Pi exit in about 20 ms with code 0                                                 | [live] |
| A nonexistent `-e` path makes Pi exit with code 1 and a message on stderr                              | [live] |
| An unknown command returns `success: false`, `error: "Unknown command: …"`                             | [live] |
| A fresh `--no-session` process already has two entries (`get_entries`)                                 | [live] |
| `get_available_thinking_levels` returns only the levels the model maps (for example `medium`, `xhigh`) | [live] |
| Loading a TypeScript extension through jiti costs about 130 ms, which is why we pre-bundle             | [live] |

---

## 4. Bridge protocol v1

The code is `src/shared/protocol/bridge.ts`. Both sides must use its encode and parse functions and
nothing else. All parse functions return `{ ok: true, value } | { ok: false, error, detail? }` and never throw.

### 4.1 Transport mapping

| Direction                  | Carried by                                                                                                                                                                                  | Used for                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Pi → host, answer required | `ctx.ui.input(title, placeholder, { signal: ctx.signal })`. `title` = `[pia1] <tool> <summary>`, `placeholder` = JSON envelope. The answer is `extension_ui_response.value` = JSON envelope | Approval gate             |
| Pi → host, no answer       | `ctx.ui.setStatus("pia", <JSON envelope>)`                                                                                                                                                  | hello, op results, events |
| Host → Pi                  | RPC `prompt` with message `/pia <JSON envelope>`                                                                                                                                            | Operations                |

Why `input`: it is the only dialog whose answer is a free-form string. Why no timeout on the gate: when a
dialog times out or its signal aborts, Pi resolves it internally and does **not** tell the client
**[code]** `PI/dist/modes/rpc/rpc-mode.js:47-79`, so a timeout would leave a dead approval card on screen.
An unanswered gate simply blocks until the user decides or the run is aborted.

### 4.2 Envelope and token

Every message is compact JSON `{ "v": 1, "k": "<token>", "t": "<kind>", … }`.

- `v` is the protocol version. The bridge ships inside our VSIX, so host and bridge can never disagree;
  the check exists to reject foreign messages.
- `k` is a random token the host generates per Pi process and passes in `PIA_BRIDGE_TOKEN`. Use at least
  128 bits, encoded with `[A-Za-z0-9_-]` (`isValidToken` requires 16+ such characters).
- A record that looks like a bridge record (status key `pia`, or a title starting with `[pia1]`) but fails
  the token or shape check is **not** shown as a normal dialog or status. Log it. If it is a dialog,
  answer `cancelled`.

The token is not a security boundary against other Pi extensions: they run in the same process with the
same privileges. It prevents accidents and casual spoofing through dialog titles.

### 4.3 Messages

| Kind (`t`)  | Direction                 | Fields                                                                                                                | Notes                                                                                                                         |
| ----------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `hello`     | Pi → host (status)        | `bridgeVersion`, `piVersion?`, `reason`, `sessionId`, `sessionFile?`, `cwd`, `trusted`, `caps[]`, `tools[]`, `config` | Sent on every `session_start` (startup, reload, new, resume, fork). The host sends no op and no prompt before the first hello |
| `gate`      | Pi → host (dialog)        | `toolCallId`, `parentToolCallId?`, `tool`, `input`, `rev`, `hints?`, `preview?`                                       | One per tool call that the bridge does not allow by itself                                                                    |
| `gateReply` | host → Pi (dialog answer) | `d: "allow"` + `expect?`, `content?` · `d: "deny"` + `reason`, `terminate?` · `d: "recompute"`                        | Anything else, including a cancelled dialog, is a denial                                                                      |
| `op`        | host → Pi (prompt)        | `id`, `op`                                                                                                            | See the op list below                                                                                                         |
| `result`    | Pi → host (status)        | `id`, `ok: true`, `data?` · `id`, `ok: false`, `error`                                                                | Arrives before the `prompt` response of the op                                                                                |
| `event`     | Pi → host (status)        | `event`: `tools` · `tree` · `inputChanged` · `log`                                                                    | Unsolicited                                                                                                                   |

`caps` are found by feature detection inside the bridge: `dryRunEdit`, `navigateTree`, `reload`,
`refreshModels`, `setActiveTools`, `label`. The host hides or degrades features whose capability is missing.

`tools[]` entries are `{ name, active, source?, exposure?, hints? }`, where `hints` are the MCP-style
annotations from `pi.getAllTools()` (`readOnly`, `destructive`, `idempotent`, `openWorld`).

Ops (`BridgeOp`), with the result `data` in `BridgeOpResultMap`:

| Op              | Bridge action                                                                               | Constraints                                                                               |
| --------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ping`          | Reply with the bridge version                                                               | —                                                                                         |
| `config`        | Merge a partial `BridgeConfig` (`autoAllow`, `previewMaxBytes`)                             | Applies to the next tool call                                                             |
| `plan`          | Enter or leave plan mode (section 8)                                                        | —                                                                                         |
| `navigate`      | `ctx.navigateTree(targetId, { summarize, customInstructions, replaceInstructions, label })` | Idle only: it throws while streaming **[code]** `PI/dist/core/agent-session.js:3161-3162` |
| `reload`        | `ctx.reload()` (settings, extensions, skills, prompts, MCP config)                          | Idle only. A new hello follows. It does not re-read `models.json`                         |
| `refreshModels` | `ctx.modelRegistry.refresh()` **[code]** `PI/dist/core/model-registry.d.ts:25`              | Follow with RPC `get_available_models`                                                    |
| `tools.set`     | `pi.setActiveTools(active)`                                                                 | Changes the tool declarations and therefore the prompt cache                              |
| `label`         | Set or clear a label on an entry                                                            | Needs the `label` capability                                                              |

Send an op only after a hello. If the bridge were missing, Pi would treat `/pia {…}` as an ordinary prompt
and send it to the model. The `prompt` response for an op must have `disposition: "handled"`; if it does
not, abort and kill the process.

### 4.4 Which calls are gated: `autoAllow`

The bridge decides locally whether a call needs the host at all. This is the only policy in the bridge.

| `autoAllow`          | The bridge allows without asking                                                                                                                      | Used when                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `readOnly` (default) | `read`, `grep`, `find`, `ls` whose real path stays inside the configured `roots` (the workspace folders) and matches no secret glob, `codemode`, `tool_search` | Modes `ask`, `acceptEdits`, `plan`; and `auto` while any deny rule exists (the host enforces deny rules, so every other call must reach it) |
| `nonWrites`          | Everything except `edit` and `write`                                                                                                                  | Mode `auto` with checkpoints on: edits still round-trip so the host can snapshot the file, and the host answers `allow` at once (about 1 ms) |
| `all`                | Everything                                                                                                                                            | Mode `auto` with checkpoints off and no deny rule                                                                                            |

The default applies until the host sends a `config` op, so a host that never configures the bridge gets
the most restrictive behavior. Tool hints never let a call through in the bridge: only the host knows the mode and
workspace trust, so MCP and extension tools always go to the host, where the approval engine decides (often
instantly). Missed-gate detection on the host uses the `autoAllow` the host configured, never the value a hello
reports.

`codemode` and `tool_search` pass because the calls they make are gated individually, with `parentToolCallId` set.

### 4.5 Size limits

`BRIDGE_LIMITS` in `bridge.ts`:

- File preview: 2 MiB per side (`previewSideBytes`, lowered by `config.previewMaxBytes`). Larger or binary
  files are sent with `omitted: "tooLarge" | "binary"` plus hashes and sizes; the UI then shows "no diff available".
- Op envelope: 1 MiB (`opBytes`), enforced by `encodeOp` and `parseOp`.
- Record size on the stream: 256 MiB in `JsonlDecoder`; a larger record is skipped (3.4).

### 4.6 Coexistence with other extensions

- `isBridgeStatus(request)`: `method === "setStatus"` and `statusKey === "pia"`.
- `isBridgeDialog(request)`: `method === "input"` and the title starts with `[pia1]`.
- Everything else is a normal extension UI request and goes to the webview: `select`, `confirm`, `input`,
  `editor` as dialog cards; `notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text` as displays.
- For a normal dialog with a `timeout`, the host retires the card on its own clock (receive time +
  timeout), because Pi sends no "closed" message. `editor` has no timeout **[code]** `rpc-types.d.ts`.

### 4.7 Failure behavior

| Event                                                  | What happens                                                                                                 | Tag                                                                    |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| The bridge file fails to load at startup               | Pi exits with code 1 and prints to stderr                                                                    | [live] with a nonexistent `-e` path; [code] `PI/dist/main.js:743-752`  |
| The `tool_call` handler throws                         | That tool call is blocked with an error result                                                               | [code] `CORE/agent-loop.js:533-539`                                    |
| No answer, malformed JSON, wrong token, or `cancelled` | The bridge denies the call. There is no timeout                                                              | [design]                                                               |
| The run is aborted while a gate is pending             | The dialog resolves to `undefined` through `ctx.signal`; the bridge denies; the host removes the card itself | [code] `rpc-mode.js:47-79`                                             |
| The host dies                                          | Pi's stdin closes and Pi exits                                                                               | [live]                                                                 |
| **The bridge is gone after a reload**                  | **Pi keeps running without the gate**                                                                        | [code] `PI/dist/core/agent-session.js:2899-2932`, to be confirmed live |

Mitigations for the last row. All three are required.

1. **Stable path.** Copy the bundled Pi extensions to `globalStorage/pi-ext/<content hash>/` and pass that
   path to `-e`. An extension update then cannot remove the file a running Pi would reload.
2. **Check before each prompt.** Call `get_commands` and verify that a command named `pia` exists and its
   `sourceInfo.path` is the path we passed. If not, do not send the prompt: restart the process.
3. **Detect a missed gate.** If a tool that the current `autoAllow` requires to be gated reaches a
   successful `tool_execution_end` without a preceding gate for that `toolCallId`, kill the process and
   tell the user.

Restricting tools with `--tools` and releasing them later is not an option: the allowlist is fixed at
startup and filters the tool registry itself **[code]** `PI/dist/core/agent-session.js:1100`, `:2777-2833`.

### 4.8 What the bridge extension does

`src/pi-extensions/bridge` registers, in order:

- **Factory**: read and remove the environment variables; feature-detect capabilities. Start nothing here.
- **`project_trust`**: return `{ trusted: "yes" | "no" }` from `PIA_PROJECT_TRUST`, or `"undecided"` when
  absent. Only command-line and personal extensions take part in this event **[doc]** `PI/docs/extensions.md`.
- **`session_start`**: send `hello`.
- **`tool_call`** (the gate), for calls not covered by `autoAllow`:
  1. If `ctx.hasUI` is false (print or JSON mode), block.
  2. For `edit` and `write`, build the preview by dry-run (section 6). If the dry-run throws, block at once
     with Pi's own error text; do not ask the user.
  3. `ctx.ui.input(...)` with the gate, passing `ctx.signal` and no timeout.
  4. `allow` → verify `expect` against the file as it is now. On mismatch, recompute and ask again with
     `rev + 1` (give up and deny after 5 rounds). If `content` is set, rewrite `event.input` (section 6.4).
     Remember a hash of the approved input for step 7.
  5. `recompute` → recompute the preview, `rev + 1`, ask again.
  6. `deny` or any parse failure → `{ block: true, reason, terminate }`.
  7. In **`tool_result`**: if the input that ran differs from the approved input, send an `inputChanged`
     event. If the user edited the content, append the note described in 6.4.
- **Command `pia`**: `parseOp`, run the op, send `result`.
- **`before_agent_start`**: the plan-mode notice (section 8).

The bridge is a command-line extension, and those load first **[code]**
`PI/dist/core/resource-loader.js:403-405`. Its `tool_call` handler therefore runs before other
extensions' handlers, which could change the input after we approved it. Step 7 detects that.

### 4.9 Stopping

1. Answer every pending dialog (ours and other extensions') with `cancelled`.
2. `clear_queue`, and put the returned text back in the editor.
3. `abort`.

Step 1 matters because another extension's hook may be waiting on a dialog without a signal, and `abort`
would then never return.

Pi forgets an `abort` that arrives before its run starts (while a prompt is preprocessed, or compacted before the
run): the run resets its abort flag when it starts **[code]** `PI/dist/core/agent-session.js` (`_runAgentPrompt`).
A Stop pressed in that window is remembered, and `abort` is sent again on `agent_start`.

---

## 5. Approval engine

### 5.1 Shape

The decision is a pure function in `src/shared/approval.ts`, called by `src/host/approval/engine.ts`:

```
decide(request, mode, rules, context) → "allow" | "ask" | "deny(reason)"
```

Evaluation order: **deny rules → the ceiling of the mode → allow rules (session, workspace, user) → the
default of the mode**. A rule can never raise a call above what the mode permits (for example, no allow
rule makes an edit possible in plan mode).

The engine holds the mutable parts: pending requests, the user's answers, rule storage.

### 5.2 Semantics by mode

| Tool class                                                    | `ask` (default)                                                                 | `acceptEdits`                                                 | `auto` | `plan`                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------ | ---------------------------------------------- |
| `read`, `grep`, `find`, `ls` inside the workspace (or Pi's own skills, prompts, themes and docs, `readRoots`) | allow | allow | allow | allow |
| `read`, `grep`, `find`, `ls` outside the workspace, or of a secret path (`~/.ssh`, `~/.aws`, `.env*`, keys, `auth.json` …) | ask | ask | allow | ask |
| `edit`, `write`                                               | ask, with a diff                                                                | allow (ask when outside the workspace or on a protected path) | allow  | deny                                           |
| `bash` lines whose every command is on the read-only allow-list (`readOnlyBashPaths`; a `cd` to the working directory itself is a no-op) and whose reads stay inside the workspace and off the secrets | allow (`readOnlyShell`; no untracked checkpoint marker); ask when `piAtelier.approval.autoAllowReadOnlyShell` is off (`flags.readOnlyShell`) | allow (same setting) | allow | allow (`planReadOnlyShell`; not affected by the setting) |
| The same lines reading outside the workspace or a secret      | ask                                                                             | ask                                                           | allow  | ask                                            |
| Other `bash`; `powershell`                                    | ask                                                                             | ask                                                           | allow  | deny                                           |
| MCP and extension tools with `readOnlyHint: true` and `openWorldHint: false` | allow | allow | allow | ask (hints are not trusted in plan mode or untrusted workspaces) |
| Other MCP and extension tools; unknown tools                  | ask                                                                             | ask                                                           | allow  | deny                                           |
| `codemode`, `tool_search`                                     | allow (their inner calls are judged one by one)                                 | same                                                          | same   | same                                           |
| `web_search`                                                  | ask; allow, with a per-run count limit, when `piAtelier.approval.autoApproveWebSearch` is on (off by default, A-14) | same                                                          | allow  | same as `ask`                                  |
| `web_fetch`                                                   | allow when the URL appeared in a user message or as a structured search result URL, at most 20 per run (`fetchLimit`, A-14); otherwise ask | same | allow | same as `ask` |
| `read_mcp_resource`                                           | allow for a URI `list_mcp_resources` returned in this chat; otherwise ask (A-10) | same                                                          | allow  | ask                                            |

Paths are judged by their real path (symbolic links resolved); when a link leads somewhere less allowed than the
text path suggests, the call asks and the card shows the real path. Only a missing name lets its nearest existing
parent stand in for it: when the real path cannot be told (a dangling link, a link loop, a path longer than the
system allows, a folder that cannot be read, more than 64 `..` after links), the path is judged protected and the
call asks (`PathInfo.unresolved`), and so does a recursive search that meets a folder it cannot list. Protected and
secret globs (and deny rules for paths) match case-insensitively, and a path with a character outside ASCII is also
compared folded (`foldName`: NFKC, full case folding, both Turkish i's as `i`), because APFS and NTFS open a name
written with a long s (U+017F) or a ligature as its ASCII form. Deny rules win in every mode, including `auto`.

Some judgements look at the disk (`PathContext.fs`, an `FsView`; src/shared/treeScan.ts; security audit 2026-12-03,
A-6 and A-7). The host and the bridge pass node's `fs`; without it these cases ask.

- **Globs** in a read-only shell line are expanded the way bash expands them (no `dotglob`, `globstar`,
  `nullglob`) and every match is judged; an expansion too large to list makes the line not read-only.
- **`..`** in a shell path is taken after the links before it, as the kernel walks the path (`lnk/../x` is next to
  where `lnk` points). Pi's file tools resolve `..` in the text, so for them the text path stands.
- **Recursive searches** (`grep -r`, `rg`, `git grep`, the `grep` tool on a folder) are walked the way the tool walks
  them (links inside are not followed; `rg` and the `grep` tool skip what `.gitignore` names, in a git repository,
  unless a glob names it; `grep --include/--exclude/--exclude-dir` apply, except that an `--exclude` before the first
  `--include` leaves the includes narrowing nothing: GNU grep then reads files that match neither, and the grep that
  runs may be GNU or BSD). A secret file in reach, or more than
  20 000 entries, makes the path protected (`PathInfo.searchReach`, reason `searchReach`). Ignore files are followed
  conservatively: a negation, `.ignore` or `.rgignore`, or a rule with an inner `/` stops or skips them. `rg
  --hidden` (so the `grep` tool) and `grep -r` also search `.git`; of it only `config` is judged, and it counts as a
  secret when it holds a credential (a user name or password in a URL, an `extraheader`, a token or password key) or
  cannot be read (`gitConfigHoldsCredential`). Reading `.git/config` by name always asks. `git grep` never reads
  inside `.git`.
- **ripgrep globs** (`rg -g`/`--glob`/`--iglob`, the `grep` tool's `glob`): ripgrep matches a glob that holds a `/`
  against each path as it names it relative to its own working directory, not to the search root (the `ignore`
  crate strips its working directory from the path as text). The policy does the same (`rgGlobRoot`): the `grep`
  tool's root is the absolute path Pi resolved and rg runs in Pi's working directory (the bridge reads
  `process.cwd()`, the host the real path of the chat's folder, `PathContext.processCwd`); a shell `rg` gets its
  operand as written. When that name cannot be told (no real path, Windows, a search root above the working
  directory), such a glob makes the search unknown, so it asks in every mode. A glob whose only `/` is a leading `**/`
  matches the base name, as rg reads it. Every `--iglob` comes after every `--glob`, as rg adds them.
- **`read`** is judged by the name Pi opens: when the written name does not exist, Pi tries a narrow no-break space
  before AM/PM, NFD, and `’` for `'` (Pi 1.x `resolveReadPath`).
- `diff` operands must be files (a folder reads the files inside it through their links); `diff -r` and
  `ls -L` with `-R` are not read-only; `git show <rev>:<path>` also reads `<path>`. `git diff` with two operands or
  more judges the first two as recursive reads (hidden files and `.git` included, `.gitignore` not followed): outside
  a work tree, or with a path outside it, git compares them as `git diff --no-index`.
- **Windows network and device paths** (`\\host\share\…`, WebDAV, `\\?\…`, `\\.\…`; normalized `//…`) are never
  touched before approval unless they lie in a workspace folder that is itself on that share (`mayTouchDisk`):
  opening one can send the user's credentials to the host (audit B-1). The policy judges them by their text,
  the previews (host and bridge) skip them, and a file tool on one outside the workspace is denied in every mode
  (`networkPath`). A shell line naming one asks.
- **Globs never backtrack** (R-1, R-2): every glob of the policy, the `@` search (`files.exclude`, `.gitignore`),
  MCP `toolExposure` patterns and the shell judgement is matched by src/shared/wildcard.ts, which moves a set of
  positions through the pattern (time ∝ text × pattern) instead of compiling a backtracking regular expression.
- **Bounded work** (A-11): a read-only line longer than 16 KiB or naming more than 256 paths is not judged (it asks);
  each distinct path is resolved once per request.

`auto` is Pi's native behavior. In an untrusted workspace only `ask` and `plan` are available.

`edit` and `write` round-trip through the gate in every mode while checkpoints are enabled, so the host
can save the previous content before the write.

### 5.3 Rules

- A rule is `{ effect: allow | deny, tool, pattern?, scope: session | workspace | user }`.
- Session rules live in memory. Workspace rules live in `workspaceState`, never in a file inside the
  repository (a repository must not be able to grant itself permissions), and apply only while
  `workspace.isTrusted`. User rules live in `globalState`.
- "Allow for this session" in the UI creates a session rule and shows its exact text first
  (for example `edit: src/**`, `bash: npm test`).

**Bash rules** match by prefix. If the command contains `;`, `&`, `|`, `$(`, backticks, `<`, `>` or a
newline, split it and require every segment to match; command substitution and redirection always ask.
Words are split on space, tab and newline only, as bash does. A line holding invisible characters (controls other
than tab and newline, format characters such as bidi controls and zero-width characters, line separators, or an
unusual space outside quotes) always asks (`BashAnalysis.hiddenCharacters`, reason `hiddenCharacters`), and the
cards show those characters as `⟨U+XXXX⟩` labels (security audit 2026-12-03, A-1 and C-1).
Option values are typed (counts are numbers, git's `-U`/`--unified` are attached-only, a separate value is never an
option and is judged as a path too), options after an operand ask for tools that do not permute, `git diff
--no-index` and `git -C` to anything but the working directory are not read-only (A-2, A-3, A-4, A-9). A `${…}`
is read as one unit, as bash reads it (blanks and `#` inside are text); one that holds quotes, escapes, braces, `$`,
newlines or command separators always asks (`BashAnalysis.complexExpansion`, A-5), and an allow rule covers a
segment only when it also splits into shell words. The chat's Pi
runs with `GIT_CONFIG_COUNT` entries `safe.bareRepository=explicit` and `core.fsmonitor=false`
(`hardenGitEnvironment`, src/host/pi/launcher.ts).
A prefix rule (`npm test`, `git log`, `pytest`) covers the command with any further arguments and options, and the
card says so. It is offered only for subcommands on a list (`PREFIX_CLIS`: read and build subcommands of git, npm,
pnpm, yarn, bun, cargo, go, uv, poetry, dotnet, gradle, mvn, deno, docker, kubectl and swift, and whole test runners
and linters), never for subcommands whose arguments run other programs or reach other repositories (`git ls-remote`,
`difftool`, `bisect`, `archive`, `rebase`, `go run`, `docker container`, `kubectl get`, ...). A command a stored prefix
rule matches is still checked (`prefixRuleCovers`), so a rule never covers another subcommand of the CLI, an option
that names a program to run, a file to write or another directory or configuration (`git grep -O`, `--output`,
`--upload-pack`, `--exec`, `-x`, `npm --script-shell` or any other npm option before `--`, `cargo --config`, `go
-exec`/`-toolexec`/`-o`, ...), or a word that could expand into one (a parameter expansion, or a glob that starts
with a wildcard). Such a command asks (security review 2026-12-08).
State in the UI and the README that this is a convenience, not a security boundary.

### 5.4 Several calls at once

- **Top-level parallel calls** arrive as gates one at a time (hooks are serial, section 1). The final
  assistant message (`message_end`) lists all tool calls of the turn, so the UI can show "1 of 3" and offer
  "approve the remaining edits".
- **Nested calls** (from a codemode script; MCP servers default to codemode exposure) carry
  `parentToolCallId` and can be pending concurrently. Track every gate by its dialog id independently. When
  the parent call ends, drop its children's pending requests.
- Nothing in a batch executes until every hook of the batch has returned. Approving the first edit does
  not write the file yet.
- **A change holds back what is judged on disk** (security review 2026-12-08). Because every call of a batch is
  judged before any runs, a call judged after an allowed change would be judged on the disk as it was: a `grep`
  after a `write` of `.gitignore` in the same message read `.env` once the write had run. So while an allowed call
  that may change the disk has not finished (`mayChangeDisk`), nothing is allowed on the strength of what the disk
  shows: the bridge passes no read on its own (`bridgeAutoAllows(…, diskSettled)`), and the host turns an allow
  that rests on the disk (`readOnly` for `read`/`grep`/`find`/`ls`, `readOnlyShell`, `planReadOnlyShell`,
  `acceptEdits`, a path rule) into ask with code `batchChange` (reason `batchChange`). The user can still approve;
  decisions that never look at the disk (command rules, web fetches of seen URLs, orchestrators, Auto mode) stand.
  - `mayChangeDisk` is false for reads, searches, web tools, orchestrators and read-only shell lines, and for a
    built-in `edit` or `write` of an ordinary file: those change one file's content, which no other judgement
    reads, and cannot create links. It is true for an `edit` or `write` of an ignore file (`.gitignore`, `.ignore`,
    `.rgignore`) or of anything in or named `.git`, for every other shell line, and for every other tool
    (extension, MCP).
  - A call holds back from the moment it is allowed until its `tool_execution_end` (the bridge also forgets every
    call at `turn_start`, the host at `agent_start` and when the run settles). So a batch of reads, or reads next to
    ordinary edits, runs as before, and a call made after the change finished (the next turn, the next call of a
    codemode script, any call in a sequential batch) is judged on the new disk.
  - Calls judged *before* the change in the same batch are not held back; they race with it as they always did.
  - Both sides keep the state: the bridge in `Gatekeeper`, the host in `Approvals` (the host's `dropChildrenOf`
    runs at every tool end).

### 5.5 Denials

The `reason` becomes the tool's error result and is read by the model **[code]**
`CORE/agent-loop.js:513-523`. Keep it short, English, and fixed in form:

```
The user rejected this edit. User feedback: <text typed by the user>
The user rejected this command.
Plan mode is active: file changes are not allowed. Describe the change instead.
```

"Reject and stop" sets `terminate: true`, which skips the next model call when every result in the batch
agrees **[code]** `PI/dist/core/extensions/types.d.ts` (`ToolCallEventResult.terminate`).

### 5.6 Mode to bridge configuration

| Mode                         | Checkpoints | `autoAllow` sent to the bridge |
| ---------------------------- | ----------- | ------------------------------ |
| `ask`, `acceptEdits`, `plan` | any         | `readOnly`                     |
| `auto`                       | on          | `nonWrites`                    |
| `auto`                       | off         | `all`                          |

### 5.7 Notifications

When the chat is hidden and a run needs the user (`piAtelier.approval.notifyWhenHidden`), the host shows a native
notification with a button that reveals the chat (`HostNotice`, src/host/actions.ts). VS Code reads
`[label](command:…)` in a notification message as a link that runs the command with the given arguments, in
Restricted Mode too, so notifications never quote what the model or another process wrote (security audit
2026-12-03, B-2): the approval notice names the tool only, a crash notice gives the exit code or signal, and MCP
errors point to the log. Every `showInformationMessage`, `showWarningMessage`, `showErrorMessage` and `withProgress`
in src/host goes through src/host/notifications.ts, which passes the message, a modal's `detail` and progress text
through `safeNoticeText` (src/shared/noticeText.ts: no `](`, invisible characters as labels); a test keeps direct
calls out.

### 5.8 Approval log

Every decision is one `info` line in the **Pi Atelier** output channel, so the user can check afterwards what ran
and who let it (src/host/session/approvals.ts):

```
approval: allowed by policy (readOnlyShell): bash "ls -la"
approval: ap3 waiting for the user (outsideWorkspace): bash "mkdir -p /tmp/x && unzip a.vsix -d /tmp/x"
approval: ap3 allowed by the user after 6.0 s: bash "mkdir -p /tmp/x && unzip a.vsix -d /tmp/x"
approval: ap4 allowed by the user and added a session rule prefix "npm test" after 2.1 s: bash "npm test"
approval: allowed by session rule prefix "npm test" (allowRule): bash "npm test -- auth"
approval: ap5 denied by the user (with feedback) after 1.4 s: bash "git push --force"
approval: allowed by the bridge in Auto mode (nonWrites): bash "npm install"
```

- Who: `policy`, a rule (its scope and pattern), `the user` (with the time the card waited), or `the bridge in Auto
  mode`. The code in parentheses is the `DecisionCode`. Cards that end unanswered say so (`dropped`, `withdrawn`,
  `denied because its parent call ended`).
- The bridge's own `readOnly` pass (built-in reads inside the workspace) is not logged. In Auto mode the bridge also
  passes commands and, without checkpoints, writes (§5.6); ChatSession logs those at `tool_execution_start` by the
  bridge's own rule (`requiresGate`), from the text only.
- What is never logged: the user's feedback text, MCP and other tools' arguments (only server › tool or the path),
  URL queries and fragments. Shell lines, paths and rule patterns go through `logText` (src/host/logText.ts): one
  line, invisible characters as `⟨U+…⟩`, credential variables and options (`GH_TOKEN=…`, `--api-key …`, `-u
  user:pass`), `Bearer …` and URL queries hidden, cut at 300 characters. Best effort: a secret written in another
  shape stays visible, as it is on the approval card.
- Incognito chats (§9.6) log nothing at all, approvals included (maintainer's decision, 2026-12-04).

---

## 6. Diff approval before a file is written

### 6.1 Computing the result

The bridge builds a private instance of Pi's edit tool with substituted file operations and executes it:

```ts
createEditToolDefinition(cwd, { operations: { readFile: real, writeFile: capture, access: real } });
```

`readFile` reads the real file (or the overlay, 6.5); `writeFile` records the content instead of writing.
The outcome is the exact before and after text, produced by the same code and version that will perform
the real edit **[code]** `PI/dist/core/tools/edit.js:38-42` (default operations), `:87-131` (execute).
For `write`, before is the current file and after is `input.content`.

- **`oldText` not found, ambiguous, or overlapping**: the dry-run throws. Block immediately with Pi's
  message. The model gets the same error it would have got, and the user is not asked about an edit that cannot apply.
- **New file**: `before` is `null`, `beforeHash` is `HASH_ABSENT`.
- **Too large or binary**: `omitted` is set; hashes and sizes only.
- **Another extension replaced the edit tool** (for example remote editing over SSH): skip the dry-run and
  send no preview. The host shows the raw `oldText` and `newText` pairs.

### 6.2 Presenting it

- In the chat: an inline diff in the approval dock and in the tool card.
- On request: a native `vscode.diff` editor. **Both sides are virtual documents** (scheme `pia-diff`), so
  opening the diff never touches the real file. The right side is served by a writable
  `FileSystemProvider`: the user can use the standard "revert block" action to reject individual hunks, or
  type into it.
- Deciding in the chat or in the diff editor resolves the same approval. Closing the diff tab decides nothing.
  When the proposal is open in the editor and the user changed its right side, Allow in the chat sends that
  version, as Accept in the editor would (6.4); so does each similar approval allowed with it.

### 6.3 If the file changes while the user is deciding

What is implemented:

- On `allow` the host sends `expect` = the `beforeHash` it showed and checkpointed. The bridge verifies it
  against the file at that instant and re-issues the gate on mismatch, with `rev + 1` and a fresh preview: the
  card shows the new proposal (and when the user had allowed their own version, the diff editor opens again with
  it, 6.4), and the user decides again. After five mismatches the call is blocked (`MAX_EXPECT_MISMATCHES` in the
  bridge).
- The protocol has the pieces for more: a `recompute` reply that makes the bridge re-issue the gate, and the
  `stale` flag of `ApprovalVM`, which disables Allow in the card.

Not implemented (the `expect` check above is what keeps a stale proposal from being written):

- Watching the file while the card waits, answering `recompute` on a change so that the card updates before the
  user decides.
- Requiring "save and recompute" when the editor has unsaved changes for that file. Unsaved changes are not on
  disk, so the proposal is computed, checked and applied without them.

### 6.4 Editing the proposal before approving

If the right side was modified, the host sends `allow` with `content` = the final text. The bridge then
rewrites the arguments in place:

- `write`: `input.content = content`.
- `edit`: `input.edits = [{ oldText: <entire before text>, newText: content }]`.

A byte order mark and line endings do not count as a change: the editor shows the text without the mark and with
one kind of line ending. The user's version is never replaced behind their back: showing or recomputing the
proposal again keeps their right side and only updates the left side. When the bridge asks again because the file
changed before it could apply the user's version (`expect` did not match), the editor opens again with the file as
it is now on the left and the user's version on the right.

The hook receives a `structuredClone` of the model's arguments **[code]** `AI/utils/validation.js:54`, so
the tool call recorded in the transcript still shows what the model asked for. To keep the model and the
screen truthful, the bridge's `tool_result` handler appends to the result: a sentence saying the user
modified the change before approving, and the actual patch (capped at 2 KB).

### 6.5 Two edits to the same file in one batch

Because nothing executes until all hooks return, the second edit's dry-run would otherwise see the file
without the first edit. The bridge keeps an **overlay**: the approved-but-not-yet-written result per path,
which `readFile` serves to later dry-runs in the same batch. Clear the overlay entry when the tool executes
or the batch ends.

### 6.6 Risks

- In a parallel batch there is a delay between approval and execution. An unmodified `edit` keeps Pi's
  patch semantics (a concurrent user change elsewhere in the file survives); `write` overwrites.
- The preview size limit means very large files are approved without a visible diff. The card must say so.

---

## 7. Checkpoints and rewind

### 7.1 Storage

- **When**: the host saves the gate's `before` content _before_ it answers `allow`.
- **Where**: `globalStorage/checkpoints/<hash of cwd>/`
  - `blobs/<sha256>` gzip-compressed file contents, deduplicated by hash
  - `journal.jsonl`, append-only, one record per write:
    `{ seq, ts, sessionId, toolCallId, path, pre: <hash | "absent">, postHash, userEntryId? }`
- Nothing is written into Pi's session file. Types are in `src/shared/checkpoint.ts`.
- Several VS Code windows can open one folder and share its store. Appends and garbage collection hold a lock file
  (`journal.lock`, taken over when its holder stops refreshing it), so no two records get the same `seq` and a
  collection never rewrites the journal over a record another window just appended.
- Not tracked: files over 5 MB, binary files. Default budget 200 MB and 30 days. Garbage-collect records
  whose session file no longer exists. Collection runs shortly after a folder's store is first used and every
  6 hours while it stays in use; the stores of folders that are not opened again are swept once a day (across
  windows) by age and size.
- **Checked when the call ends**: the file must hold what the approved call writes (the proposal, or the user's
  version of it, 6.4). Anything else means the file changed between the approval and the execution (the user saved
  it while a later gate of the batch waited, or an earlier call of the batch to the same file failed). The saved
  content is then not what the call replaced, so the change is recorded as `untracked` for that file: a rewind
  leaves it alone and says that it may be incomplete, instead of dropping the other change without asking.

### 7.2 Joining to the session tree

A journal record belongs to the assistant entry whose message contains its `toolCallId`. Rewind points are
user messages. Rewinding to a user message means undoing, in reverse physical order, **every journal record
written after that point in time**, whichever branch or session wrote it. The working tree has one
timeline even though the conversation has many.

### 7.3 Rewind operations

| Operation           | Implementation                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rewind code         | Plan the inverse writes; detect conflicts (current hash ≠ last `postHash` means someone else changed the file: ask); save what will be overwritten and journal the restore first, so it can be redone even after a crash; then replace each file through a temporary file and a rename, after reading it once more (a file that changed since the question is left alone and reported) |
| Rewind conversation | Default: bridge `navigate` to the entry before the user message, which branches inside the same file and returns the original prompt for the input box. Alternative: RPC `fork` for a separate session file                                                                                                                                                                            |
| Both                | Code first, then conversation. If the code step is interrupted, do not run the conversation step                                                                                                                                                                                                                                                                                       |

All three require an idle session.

### 7.4 Limits

- Changes made by `bash` are not tracked. Turns that ran `bash` are marked "rewind may be incomplete". A
  shadow-git implementation can replace the blob store later; keep the store behind an interface.
- Some local model servers produce low-entropy tool call ids. Match on `sessionId` and timestamp as well **[guess]**.

---

## 8. Plan mode

Pi has no plan mode by design. Ours must not hide anything from the transcript.

- **Restriction**: gate only. The approval engine denies writes (5.2); tool declarations stay unchanged so
  the prompt cache survives. `hideWriteTools` is an opt-in that calls `setActiveTools`, reusing the
  save/restore logic (`toolsBeforePlanMode`) of `PI/examples/extensions/plan-mode/index.ts`.
- **Telling the model**: the bridge's `before_agent_start` handler returns a custom message with
  `display: true`, once, on the first run after plan mode is entered (about 60 tokens). On leaving, one
  visible message says so. Whether the notice is already in the conversation is derived from
  `ctx.sessionManager.getBranch()`, so it survives restart and branch changes.
- **Reuse** from the official sample (MIT): `isSafeCommand` in `PI/examples/extensions/plan-mode/utils.ts`
  for the read-only bash allowlist; the state restoration pattern.
- **Do not reuse**: its `display: false` hidden messages and its `context` hook that prunes history. Both
  break transparency, and the second breaks caching.
- **From plan to execution**: when the run settles in plan mode, the last assistant message is shown as a
  plan card. The user picks the next mode in the dock and sends a visible, editable user message. No extra
  tool is registered.
- **Questions before a plan**: the plan notice tells the model to ask what it needs and end its turn; the user
  answers in the plan card's reply field (a `revise`, so the chat stays in plan mode). The card recognizes a
  question and offers the reply first (webview.md §8.2).

Risk: with gating only, a model may still attempt an edit and lose a turn. The denial text steers it.

---

## 9. Sessions

### 9.1 Index

- Session files: `~/.pi/agent/sessions/--<cwd>--/<timestamp>_<id>.jsonl`. The directory name is the cwd
  with the leading separator removed and `/`, `\`, `:` replaced by `-` **[code]**
  `PI/dist/core/session-manager.js:290-294`. That mapping is lossy, so match sessions to a workspace by the
  `cwd` in the file's header line, not by directory name.
- Honor `PI_CODING_AGENT_SESSION_DIR`, the `sessionDir` setting, and `PI_CODING_AGENT_DIR`.
- Watch the directory. Cache by `(mtime, size)` and scan only appended bytes. Parse with `parseJsonLines`
  and the `isSessionHeader` / `isSessionEntryLike` guards. Large lines (base64 images) are normal.
- The index reads files only. It never writes a session file.

### 9.2 Cold and warm sessions

- **Cold**: shown from the JSONL file without a process (version 3 files only; older ones need Pi to migrate them).
- **Warm**: the first action that needs Pi spawns the process with `--session <file>`.
- Reclaim a process that has been idle and not visible for 10 minutes. Keep at most 4 live processes.
- Never open the same session in two processes. If the file grows from outside (the CLI is using it), warn.

### 9.3 Operations

| Operation                | How                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| New, switch, fork, clone | RPC `new_session`, `switch_session`, `fork`, `clone`; then wait for the hello and rebuild state      |
| Rename                   | Live session: RPC `set_session_name`. Not live: through a short-lived process. Do not edit the JSONL |
| Tree view                | RPC `get_tree`; navigation through the bridge `navigate` op                                          |
| Delete                   | Move the file to the trash, after confirmation                                                       |

### 9.4 Window reload

v1 reconnects only. After a reload the chat is restored cold from the file, and a run that was in progress
is shown as interrupted. `src/host/pi/transport` is an interface so that a detached relay process can be
added later; because the bridge is in-band, a relay only has to forward one stdio pair.

### 9.5 Risks

- Pi creates the session file only once a conversation exists **[code]** `session-manager.js:794-800`.
  Until then `sessionFile` in `get_state` and in the hello is absent.
- On load, the leaf is the last entry in the file **[code]** `session-manager.js:732-741`. Navigating
  without writing anything (no summary, no new message) is therefore not remembered across a restart.

### 9.6 Incognito chats

A chat that leaves nothing on the device (user request, 2026-12-04). Started only with **New Incognito Session**
(`piAtelier.newIncognitoSession`: command palette, the `…` menus of the chat view, a chat tab and the Sessions view;
`ctrl/cmd+shift+n` when `chat.newSessionShortcut` is on), always in a new editor tab. The flag is fixed for the life
of the chat (`ChatSessionOptions.incognito`, `ChatSession.incognito`) and is never combined with a session file.

| What a normal chat keeps                                    | Incognito                                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Pi's session file                                           | `pi --no-session` (`SessionManager.inMemory`, Pi 1.0.2 … 1.7.0): no file, nothing to resume                 |
| Checkpoints in `globalStorage/checkpoints/`                 | `MemoryCheckpointStore` (src/host/checkpoint/memoryStore.ts), one per chat, 100 MB; past the cap a change is recorded untracked. Cleared on dispose. Other chats' rewinds never see these changes (the hash check before a restore still catches a file both changed) |
| Pi's saved shell output (`$TMPDIR/pi-bash-*.log`, never deleted by Pi), MCP resources, temporary files of the commands Pi runs | `TMPDIR`, `TMP` and `TEMP` point to a private folder `<tmp>/pi-atelier-incognito-<uid>/c-XXXXXX` (0700, `owner.json` with the extension host's pid; src/host/session/incognitoDir.ts). Deleted after Pi exits; on deactivate and process exit; and by the next activation's sweep when the owning process is gone |
| The guard's full outputs in `globalStorage/tool-output/`    | `<private folder>/tool-output` (`LaunchEnvOptions.tempDir` → `guardLaunchEnv(outputDir)`)                   |
| The chat record (key, cwd, file, first prompt as title) in workspace state, "recently closed" | No record (`ChatRegistry`): never saved, never restored |
| The tab, its title and the webview state (draft, scroll) in VS Code's window state | View type `piAtelier.incognitoPanel` without a serializer or activation event, so VS Code does not keep the tab; fixed title "Incognito chat"; the webview never calls `setState` |
| Log lines (approvals, the launch line, Pi's stderr, bridge messages, refused links, failed commands) | None: the session, its launch and RPC connection, its bridge and its webview link get a silent logger (src/host/session/incognito.ts). Lines about the extension itself, not about a chat (finding Pi, preparing the bundled Pi extensions, settings changes), are unchanged |

Consequences:

- **Restarts lose the conversation**, which lives only in Pi's memory. A settings change that needs a new process
  (`restart-session`) does not restart an incognito chat that has a conversation: the notice
  `incognitoRestartSkipped` says so once per process. **Restart Pi** asks first (`HostActions.confirmIncognitoRestart`).
  After a crash, a confirmed restart, or the restart that recovers a missing bridge (§4.7, never skipped), the next
  start shows `incognitoRestarted`.
- Not offered: `/export` (Pi refuses to export an in-memory session anyway), `/tree` and the Session tree view (it
  reads the file; the view says "An incognito chat has no session tree"), **Continue in Pi's terminal** (`pi` there
  would start a saved session). Approval cards only add session rules, as in any chat, and the chat's rule store
  keeps any rule it is given for the session only (`RuleStoreDeps.sessionOnly`), so no command or path reaches
  VS Code's state database.
- An extension's `editor` dialog opened in an editor tab uses a virtual document (scheme `pia-dialog`, held in
  memory), not an untitled one: hot exit would back an untitled document up and bring it back in a later window.
  While the tab has unsaved changes VS Code may still keep its own backup of them, as for any editor, until the
  tab is closed.
- Still written, outside Pi Atelier's control: the model and thinking level Pi saves as its defaults
  (`settings.json`), `mcp.log` (MCP servers' own log lines), `trust.json` when the user picks "remember" for a
  project, VS Code's editor history for files opened from the chat, the clipboard. The model server receives the
  conversation as in any chat. Incognito is about this device's disk, not about what is sent.

---

## 10. Process management

### 10.1 Finding Pi

In order: the `piAtelier.pi.path` setting → `PATH` → known locations (`~/.pi/agent/bin/pi`, npm global
bin) → the login shell (`$SHELL -ilc 'command -v pi'`, 5 s limit, cached). Then `pi --version` to check the minimum.

Pi needs Node 22.19 or newer. That is Pi's own runtime, not the extension host's.

### 10.2 Environment

Always merge the login-shell environment into the child's environment. The `bash` tool runs the user's
development tools, which need the same `PATH` as their terminal. Resolve it once and cache it.

### 10.3 Start, stop, crash

- **Windows** **[guess]**: resolve an npm `.cmd` shim to `node <cli.js>` and spawn that directly; stop with
  `taskkill /T`.
- **Stop**: close stdin → wait → `SIGTERM` → wait → `SIGKILL`.
- **Crash or unexpected exit**: show the tail of stderr; restart with `--session`; at most 3 restarts in 60 s.
- **No model configured**: Pi exits with code 1 in non-interactive modes **[code]** `PI/dist/main.js:754-757`.
  Detect it and show the "set up a model" onboarding instead of a crash.

### 10.4 Project trust

Pi's project trust decides whether `.pi/settings.json`, `.pi/mcp.json`, project extensions, skills and
prompts load. RPC mode cannot show Pi's own trust prompt; with no decision, project resources are skipped
**[doc]** `PI/docs/security.md:77-82`.

- The host inspects the workspace for protected resources and reads `~/.pi/agent/trust.json`. Read only.
- If a decision is needed, ask in VS Code, then pass it through `PIA_PROJECT_TRUST`; the bridge's
  `project_trust` handler returns it. When the user chooses "remember", the handler returns
  `remember: true` and **Pi** writes `trust.json`.
- In VS Code Restricted Mode (untrusted workspace): pass `--no-approve`, and allow only `ask` and `plan`.
- A chat is trusted only when the window is trusted **and** its cwd is a workspace folder or below one (in a window
  without folders: the home folder). A session of another project resumed in this window gets `--no-approve`,
  `ask` and `plan` only, no workspace rules, and an "outside this workspace" banner (security audit 2026-12-03,
  B-9). `piAtelier.sessions.*` commands act only on sessions the index lists.
- The MCP service runs `pi mcp list`, `logout` and sign-in with the home folder as cwd when the workspace is
  untrusted (Pi would otherwise load the folder's `.pi/mcp.json` whenever its own trust.json trusts the folder or a
  parent), and shows the project as untrusted. The import scan offers no workspace file and does not expand
  `${workspaceFolder}` there; a server whose configuration contains the workspace path is never written to the
  user-level file (B-3, B-4).

Note: `AGENTS.md` and `CLAUDE.md` load regardless of trust **[doc]** `PI/docs/security.md:57`.

### 10.5 Remote development

`extensionKind: ["workspace"]`: Pi, the files and the local model endpoints are on the workspace side.
VS Code for the Web is not supported.

---

## 11. State model

### 11.1 Per-session state machine

```
cold ──spawn──▶ starting ──process up──▶ handshaking ──hello──▶ idle
idle ⇄ running { streaming | awaitingApproval | compacting | retrying }
any ──▶ switching (new / switch / fork, until the next hello)
any ──▶ crashed
```

Return to `idle` on `agent_settled`, never on `agent_end`.

### 11.2 Transcript

- Confirmed part: session entries (from `get_entries`). Live part: the tail being streamed, built from
  `message_update` deltas and `tool_execution_*` events.
- On `turn_end` and on `agent_settled`, call `get_entries` with `since` = the last known entry id, replace
  the live tail with the returned entries, and pick up their ids.
- Reconstruct streaming content by `contentIndex`. Replace buffered deltas with the authoritative value in
  `text_end`, `thinking_end`, `toolcall_end`, and the whole message on `message_end` **[doc]** `PI/docs/json.md`.

### 11.3 Host and webview

The host derives a `ChatSnapshot` and sends the webview a snapshot followed by `UiDelta`s. Host and webview
apply deltas with the same shared function, which guarantees the stream and the snapshot agree. Deltas are
batched every 33 ms and withheld while the webview is hidden; on becoming visible it gets a fresh snapshot.
Details are in `webview.md`.

Messages from the webview are validated at the boundary. Each carries a request id and is acknowledged.

---

## 12. Test strategy

| Layer                                                                                                                                                             | What it covers                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit (Vitest)                                                                                                                                                     | JSONL decoder (separators, chunk splits, overflow); bridge encode/parse; `decide()` truth table; bash splitting; restore planning; transcript reduction |
| Fake Pi (`test/mocks/fake-pi`): a process that plays a scripted JSONL dialogue                                                                                    | Correlation, crash and restart, serial approvals, abort with pending dialogs, detection of a missing bridge                                             |
| Real Pi + mock OpenAI-compatible server (`test/mocks/openai-server`), with `PI_CODING_AGENT_DIR` pointing at a temp directory, on Pi 1.0.2 and the latest release | Edit approval; the denial reason reaching the next model request; two edits to one file; plan mode; tree navigation; recovery after `kill -9`           |
| Transparency golden                                                                                                                                               | In normal mode, the `messages` and `tools` the mock server receives are identical with and without the bridge loaded                                    |

Tests never touch the real `~/.pi/agent` and never call a real model.

---

## 13. Verified and unverified

Verified live (Pi 1.0.2):

- Extension command via `prompt`: arguments intact, `handled` after the handler returns, no session entry.
- Extension UI round trip; concurrent commands during pending dialogs; out-of-order and unknown-id answers.
- Startup failure on a missing `-e` path; exit on stdin close; unknown-command error.
- Timings and memory in 3.7.
- The wire types in `pi-rpc.ts`, `JsonlDecoder` and `classifyRecord` against real output of `get_state`,
  `get_commands`, `get_available_models`, `get_entries`, `get_tree`, `get_session_stats` and an `input` dialog.
- Pi loads our bundled `.mjs` extensions through `-e`.
- The whole end-to-end suite (`test/e2e`, which also confirms items 1–8 below) passes on Pi 1.2.0, 1.5.0,
  1.6.1 and 1.7.0 (`npm run test:pi-compat`, 2026-12-02). The RPC types are identical in 1.0.2 and 1.7.0; the
  only change we had to absorb is the wording of the broken-`models.json` warning of 1.7.0 (`piCli.ts`).

Read in code only. **Confirm each of these in the first integration tests, before building on it:**

1. `tool_call` hooks are serial across a parallel batch, and no tool executes until all hooks returned.
2. A pending gate that honors `ctx.signal` lets `abort` complete; one that ignores it hangs.
3. A blocked call produces an error tool result whose text is exactly our `reason`.
4. After `reload`, a bridge whose file disappeared is silently absent (fail-open), and mitigations 1–3 in 4.7 catch it.
5. `createEditToolDefinition` dry-run from a bundled extension works on 1.0.2 and on the latest Pi, and its
   output equals what the real edit writes.
6. Mutating `event.input` changes what executes but not the tool call stored in the transcript.
7. `ui_prompt_start` exposes the title but not the placeholder; `setStatus` text passes through unmodified.
8. `PIA_PROJECT_TRUST` through the `project_trust` handler loads or skips `.pi` resources as intended.
9. Windows: shim resolution and process-tree termination.

Not done in v1: surviving a window reload with a running agent (relay); rewinding `bash` changes; a
host-side MCP client; VS Code for the Web.
