<p align="center">
  <img src="media/icon.png" width="112" alt="">
</p>

<h1 align="center">Pi Atelier</h1>

<p align="center">
  <b>A chat workbench for the <a href="https://pi.dev">Pi coding agent</a> in VS Code</b><br>
  diff approvals · checkpoints and rewind · local models · web search · MCP
</p>

<p align="center">
  <a href="https://github.com/akahire6/pi-atelier/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/akahire6/pi-atelier/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="VS Code 1.100 or newer" src="https://img.shields.io/badge/VS_Code-1.100%2B-2f80ed">
  <img alt="Pi 1.0.2 or newer" src="https://img.shields.io/badge/Pi-1.0.2%2B-5b5fd6">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-34c38f"></a>
  <img alt="No telemetry" src="https://img.shields.io/badge/telemetry-none-34c38f">
  <img alt="Preview" src="https://img.shields.io/badge/status-preview-f2a33a">
</p>

<p align="center"><b>English</b> · <a href="README.ja.md">日本語</a></p>

<p align="center">
  <img src="media/readme/hero.png" width="100%" alt="Three Pi Atelier views: a chat that shows a failing test run with its raw tool call, an edit waiting for approval as a diff, and the Models settings with detected local servers">
</p>

A chat workbench for the [Pi coding agent](https://pi.dev) in VS Code. Pi Atelier runs Pi in RPC mode and adds
what an editor is good at: diff approvals before a file is written, checkpoints and rewind, a session tree,
editor context, local model setup, web search and MCP management. It hides nothing: every tool call, its raw
arguments and its raw result, and every message the model receives, stay one click away.

Built for local models (llama.cpp, Ollama, LM Studio, vLLM) with 32K–131K context windows, and works with any
model Pi can use.

> **Preview.** Pi Atelier is at version 0.x. Pi is installed separately. Pi Atelier sends **no telemetry**.
>
> Pi Atelier is an independent project: it is not made, endorsed or supported by the authors of Pi. Most of its code
> was written by AI agents; see [How this was built](#how-this-was-built).

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="media/readme/feature-plan.png" alt="A plan card in Plan mode: a numbered plan with Execute (Ask), Execute (Auto-edit) and Keep planning"><br>
      <b>Plan, then execute.</b> Pi explores with read-only tools and proposes a numbered plan. Run it in Ask or
      Auto-edit, ask for changes, or keep planning.
    </td>
    <td width="50%" valign="top">
      <img src="media/readme/feature-incognito.png" alt="An empty incognito chat tab that explains what is not kept"><br>
      <b>Incognito chats.</b> No session file, no checkpoints on disk, no log lines; the conversation ends with the
      tab.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="media/readme/feature-context.png" alt="The @ mention popup offering the selection and files, above a message with attached file chips"><br>
      <b>Editor context.</b> <code>@</code> mentions files and the selection. Each message shows what was sent to
      the model and what it cost in tokens.
    </td>
    <td width="50%" valign="top">
      <img src="media/readme/feature-permissions.png" alt="The Permissions tab: default approval mode, saved allow and deny rules, paths that always ask"><br>
      <b>Rules you can read.</b> The default mode, every saved allow and deny rule, and the paths that always ask,
      in one place.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="media/readme/feature-mcp.png" alt="The MCP tab: servers with their state, how their tools reach the model, and what they cost per request"><br>
      <b>MCP, imported and checked.</b> Bring servers over from Claude Code, Cursor, VS Code and others, see their
      state, and choose how their tools reach the model.
    </td>
    <td width="50%" valign="top">
      <img src="media/readme/feature-japanese.png" alt="A chat in Japanese: the question, a short reasoning note and an answer with a code block"><br>
      <b>English and Japanese.</b> The whole interface in both languages, with typography that suits Japanese
      text.
    </td>
  </tr>
</table>

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start with a local model](#quick-start-with-a-local-model)
- [Approval modes and diff review](#approval-modes-and-diff-review)
- [Checkpoints and rewind](#checkpoints-and-rewind)
- [Sessions and the session tree](#sessions-and-the-session-tree)
- [Incognito chats](#incognito-chats)
- [Attachments and mentions](#attachments-and-mentions)
- [Local models: detection and small context windows](#local-models-detection-and-small-context-windows)
- [Web search](#web-search)
- [MCP servers](#mcp-servers)
- [Settings](#settings)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Privacy and network](#privacy-and-network)
- [Security](#security)
- [How Pi's principles are kept](#how-pis-principles-are-kept)
- [Troubleshooting](#troubleshooting)
- [How this was built](#how-this-was-built)
- [Development](#development)
- [License](#license)

## Features

- **Chat** in the secondary side bar, the activity bar or any number of editor tabs, with streamed Markdown, code
  highlighting, math, Japanese-friendly typography, thinking blocks and three levels of detail.
- **Tool cards** with a rendered view, the raw arguments and the raw result, and the estimated token cost of each
  result.
- **Approval modes**: Ask, Auto-edit, Auto (Pi native) and Plan. Edits are shown as the exact diff Pi's own edit
  tool would apply; review or change them in VS Code's diff editor before you accept.
- **Checkpoints and rewind**: restore the files the agent changed, the conversation, or both.
- **Sessions** shared with the Pi CLI, a **session tree** with branches, labels and forks.
- **Incognito chats** that leave nothing on this device: no session file, no checkpoints on disk, no log lines.
- **Editor context**: `@` mentions, the selection attached automatically, the active file as a suggestion, images.
- **Local models**: detect llama.cpp, Ollama, LM Studio and vLLM servers, add them to Pi's `models.json` after
  reviewing the diff, check their health and speed, and tune compaction for small context windows.
- **Web search** for Pi (Brave, Tavily, Exa or SearXNG) and page fetching sized to the context window.
- **MCP**: server status, exposure, sign-in, and import from Claude Code, Claude Desktop, Cursor, VS Code, GitHub
  Copilot CLI and Cline.
- **Pi extensions keep working**: their dialogs, notifications, status and widgets appear in the chat.
- English and Japanese user interface.

## How it works

<p align="center">
  <img src="media/readme/architecture.png" width="100%" alt="Diagram: the Pi Atelier webviews and extension host in VS Code talk to an unchanged Pi over JSON-RPC; Pi Atelier's bridge in Pi sends each tool call to the extension's approval policy before it runs; Pi talks to your model, the search provider and MCP servers. Below: one tool call in five steps, from the model's request to the policy's decision (run, ask or refuse) and the checkpoint before an edit.">
</p>

Pi Atelier starts Pi in RPC mode and talks to it over standard input and output; Pi itself is not changed. The small
extensions that Pi Atelier loads into Pi ask the extension before a tool runs (the bridge), keep tool output within
the model's context window (the guard) and add `web_search` and `web_fetch`. More in
[docs/architecture.md](docs/architecture.md).

## Requirements

- **VS Code 1.100 or newer.** The chat moves to the secondary side bar on 1.106 or newer.
- **Pi 1.0.2 or newer**, installed separately on the machine where your files are (with Remote - SSH, WSL or a dev
  container: the remote side). Pi needs Node.js 22.19 or newer; its installer can set that up. **Pi 1.8.0 or newer
  is recommended**: earlier Pi releases pin versions of their dependencies (`undici`, and `cross-spawn`, which
  matters on Windows) that have published security advisories.
- **A model** Pi can use: a local OpenAI-compatible server (llama.cpp, Ollama, LM Studio, vLLM) or any provider you
  have configured in Pi.
- Optional, for web search: an API key for [Brave Search](https://brave.com/search/api/) (default),
  [Tavily](https://tavily.com) or [Exa](https://exa.ai), or a self-hosted [SearXNG](https://docs.searxng.org)
  instance (no key).

**Windows** is less tested than macOS and Linux: CI builds Pi Atelier and runs its type check and unit tests on
Windows too, but the end-to-end tests (with the real Pi) run only on Linux and macOS, and the VS Code integration tests
only on Linux. Expect rough edges there, and please report them.

## Install

1. Install Pi (see [pi.dev](https://pi.dev)):

   ```sh
   # macOS and Linux
   curl -fsSL https://pi.dev/install.sh | sh
   # Windows (PowerShell)
   powershell -c "irm https://pi.dev/install.ps1 | iex"
   # or with npm
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   ```

2. Install **Pi Atelier** from a `.vsix` file. It is not on the Visual Studio Marketplace or Open VSX.
   - Download `pi-atelier-<version>.vsix` and `pi-atelier-<version>.vsix.sha256` from a
     [GitHub release](../../releases) and check them:

     ```sh
     sha256sum --check pi-atelier-<version>.vsix.sha256   # macOS: shasum -a 256 --check …
     gh attestation verify pi-atelier-<version>.vsix -R akahire6/pi-atelier
     ```

     The checksum catches a damaged download. The attestation, checked with the [GitHub CLI](https://cli.github.com),
     shows that the file was built by this repository's release workflow from the release's tag (releases from 0.1.1
     on). On Windows, compare `(Get-FileHash pi-atelier-<version>.vsix).Hash` with the `.sha256` file.

     Then run `code --install-extension pi-atelier-<version>.vsix` (or Extensions view › `…` ›
     **Install from VSIX…**).
   - To run the latest `main`, build it from a clone of this repository:
     `npm ci && npm run package` writes `pi-atelier-<version>.vsix`.

   An extension installed from a VSIX does not update itself: watch the repository's releases for new versions.
3. Open the chat: click the Pi Atelier chat icon (a speech bubble), or press **Alt+P** (**Ctrl+Cmd+P** on macOS). The **Get Started with Pi Atelier** walkthrough
   (Help › Welcome) goes through the setup step by step.

Pi Atelier finds `pi` on your `PATH`, in the usual install locations and through your login shell. If it does not,
set `piAtelier.pi.path`.

## Quick start with a local model

### llama.cpp

Start `llama-server` with a model and a context size. `--jinja` uses the model's chat template, which tool calls
need:

```sh
llama-server -m ~/models/your-model.gguf --jinja -c 32768 --port 8080
```

Then, in VS Code:

1. Open the chat. With no model configured it offers **Detect local servers**; or run
   **Pi Atelier: Detect Local Model Servers** from the Command Palette.
2. In the **Models** tab, choose **Add…** next to the llama.cpp server and pick the model.
3. Review the diff of `~/.pi/agent/models.json` and save it. Pi and the Pi CLI now see the model.
4. If the context window is small (under about 56K tokens), accept the proposed compaction setting (see
   [below](#local-models-detection-and-small-context-windows)).
5. Ask something. The footer shows the phase (evaluating the prompt, thinking, generating), tokens per second,
   time to first token and how full the context is.

![The Models tab: detected servers, configured models with context window and thinking, and a compaction proposal](media/screenshots/settings-models.png)

Pi's built-in llama.cpp provider needs llama.cpp in router mode. Pi Atelier registers single-model servers through
`models.json`, so a plain `llama-server` works too.

### Ollama

Ollama's default context window is small for an agent. Raise it before you start, and pull a model that supports
tool calls:

```sh
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
ollama pull <model>
```

Then detect and add it as above (Ollama listens on port 11434).

### Other servers and remote GPUs

LM Studio (port 1234) and vLLM (port 8000) are detected the same way; for vLLM, enable tool calls when you start it
(`--enable-auto-tool-choice` with the tool-call parser of your model). A server behind an SSH tunnel or on another
machine is detected once you add its URL to `piAtelier.local.endpoints` (for example `http://127.0.0.1:8002`). With
Remote - SSH, Pi Atelier runs on the remote machine, so `127.0.0.1` there is the GPU machine itself.

Models from cloud providers that you set up in Pi (for example with `/login` in the Pi CLI) appear in the model
picker as well.

## Approval modes and diff review

The mode decides what Pi may do without asking. Choose it from the pill at the bottom left of the chat, press
**Shift+Tab** in the chat, or run **Pi Atelier: Set Approval Mode…**. New chats use `piAtelier.approval.defaultMode`.

| Mode                 | Reads in the workspace | Edits in the workspace | Shell commands and other tools |
| -------------------- | ---------------------- | ---------------------- | ------------------------------ |
| **Ask** (default)    | run                    | ask, with a diff       | ask (read-only commands run)   |
| **Auto-edit**        | run                    | run                    | ask (read-only commands run)   |
| **Auto (Pi native)** | run                    | run                    | run                            |
| **Plan**             | run                    | refused                | read-only commands only        |

- **Auto** is how Pi behaves in its terminal. The first switch to it asks once.
- **Plan** has Pi explore and propose a plan without changing anything. When the plan is ready, run it in Ask or
  Auto-edit, ask for a revision, or keep planning. When Pi asks you questions first, the card says so and you answer
  in its reply field; Pi stays in plan mode. The instruction Pi receives for plan mode is shown in the chat.
- Edits outside the workspace and on protected paths (`.git/`, `.gitattributes`, `.gitmodules`, `.husky/`,
  `.githooks/`, `.pi/`, `.vscode/`, secrets …) always ask, even in Auto-edit. Reads (`read`, `grep`, `find`,
  `ls`) outside the workspace or of secret files (`~/.ssh`, `~/.aws`, `.env*`, keys, Pi's `auth.json` …) ask in Ask,
  Auto-edit and Plan; Pi's own skills, prompt templates and docs are read without asking. Paths are judged by where
  symbolic links really lead. A `grep` of a folder also asks when a secret file is within its reach (its `glob`
  included; files your `.gitignore` excludes are not), and `read` is judged by the name Pi actually opens. On
  Windows, file tools on a network or device path (`\\server\share\…`, `\\?\…`) outside the workspace are refused
  without being opened, so no credentials go to that server before you decide.
- **Read-only commands** run without asking in Ask, Auto-edit and Plan when everything they read is in the workspace
  and not a secret: `ls`, `cat`, `head`, `grep`/`rg`, `find` (without `-exec`/`-delete`), `git status`/`log`/`diff`
  and the like, piped together, optionally after `cd` to the workspace itself. Anything else asks: another `cd`, a
  redirect into a file, command substitution, `env`, a path outside the workspace, an option after a file name or a
  count that is not a number (`head a.txt -n x`), `git diff --no-index`, `git -C` to another folder, `diff -r`,
  `ls -LR`, a `${…}` with quotes or separators inside, or invisible characters (control characters, bidirectional or
  zero-width characters, unusual spaces), which approval cards show as `⟨U+202E⟩`. Globs are expanded the way bash
  expands them and every match is judged; `..` after a symbolic link is judged where it really leads; a recursive
  search (`grep -r`, `rg`, `git grep`) asks when a secret file is within its reach; `git show HEAD:.env` counts as
  reading `.env`. These commands do not mark a checkpoint as incomplete. To approve every shell command in Ask and Auto-edit, turn off
  `piAtelier.approval.autoAllowReadOnlyShell` (Plan mode keeps running read-only commands).
- `web_fetch` asks before it opens a URL the model made up (one that did not come from you or a search result), and
  it does not follow redirects to another site on its own.
- In an untrusted workspace (Restricted Mode) only Ask and Plan are available. So it is for a chat that works in a
  folder outside the workspace (a session of another project opened from the Sessions view): open that folder in
  its own window to use every mode.

When Pi wants to change a file, the **approval dock** above the input shows the diff that Pi's own edit tool
computes, so what you approve is exactly what will be written:

![An edit waiting for approval: the diff in the tool card and in the approval dock, with allow, deny and review buttons](media/screenshots/edit-approval.png)

| Key                | Action                                                                     |
| ------------------ | -------------------------------------------------------------------------- |
| `1` or Enter       | Allow once                                                                 |
| `2`                | Allow, and add the suggested rule for this session (for example `edit: src/**`) |
| `3` or Esc         | Deny                                                                       |
| Tab                | Write a reason; Enter denies with it, and Pi receives it                   |
| Shift+`3`          | Deny and stop the run                                                      |
| `D`                | Review in VS Code's diff editor                                            |
| `J` / `K`          | Next / previous pending approval                                           |

In the diff editor you can revert hunks or type your own changes on the right side, then accept (Ctrl+Enter,
Cmd+Enter on macOS) or reject (Ctrl+Shift+Backspace, Cmd+Shift+Backspace). If you changed the proposal, Pi is told,
with the patch, so the model and the transcript stay truthful. If the file changes on disk while you decide, the diff
is recomputed before you can allow it.

Rules ("allow for this session", or the session, workspace and user rules in the **Permissions** tab of the settings)
never raise a call above what the mode allows. Rules for shell commands match by prefix and are a convenience,
**not a security boundary**; commands with substitutions or redirections always ask. A deny rule for a shell command
also looks through `env`, `sudo`, `sh -c` and the like, and in Auto mode a line it cannot see into (an interpreter
such as `awk` or `python -c`, `git -c`, an unfamiliar wrapper) asks instead of running; still, a program can always
start another one, so a deny rule narrows what runs unasked rather than forbidding it.

## Checkpoints and rewind

Before Pi changes a file, Pi Atelier saves its previous content in VS Code's own storage (never in your repository
or in the session file). The **Rewind** button on each of your messages offers:

- **Restore code**: put the files back as they were before that message.
- **Rewind conversation**: continue from just before that message, with your prompt back in the input.
- **Restore code and conversation**: both.

Changes made by shell commands cannot be tracked; the menu says so for those turns. A file that was changed by
something else in the meantime is left alone and reported. Checkpoints can be turned off with
`piAtelier.checkpoints.enabled`.

## Sessions and the session tree

Every chat is an ordinary Pi session in `~/.pi/agent/sessions`, so you can continue it in a terminal with `pi -c`
(or with **Pi Atelier: Continue in Terminal**), and continue CLI sessions in the chat.

- **Sessions** (in the Pi Atelier view of the activity bar) lists this workspace's sessions by date, with search;
  sessions of other folders are one click away. Open a session in the chat or in a new tab, rename it, or delete it
  (it moves to the trash).
- **Session tree** shows the branches of the current session, filtered the way Pi's `/tree` filters them. Continue
  from any message (with or without a summary of the branch you leave), fork a new session from it, or label it.
- In the chat, a message with several branches shows a `‹2/3›` pager.

## Incognito chats

Run **Pi Atelier: New Incognito Session** (also in the `…` menu of the chat, of a chat tab and of the Sessions view;
`Ctrl+Shift+N` / `Cmd+Shift+N` in the chat when `piAtelier.chat.newSessionShortcut` is on). The chat opens in a new
tab marked **Incognito**, and Pi Atelier and Pi keep nothing of it on this device:

- Pi runs with `--no-session`: there is no session file, so the chat is not in the Sessions view and cannot be
  continued later.
- Checkpoints stay in memory (up to 100 MB), so rewinding works while the tab is open.
- Pi's saved shell output, the output guard's full outputs and the temporary files of the commands Pi runs go to a
  private folder that is deleted when the chat closes (or, after a crash, the next time VS Code starts).
- Nothing about the chat is written to the **Pi Atelier** log, approvals included, and VS Code keeps neither the tab
  nor its draft: the tab title never shows your prompt.

Closing the tab, reloading the window or restarting Pi ends the conversation for good. When a setting changes that
needs Pi to restart, an incognito chat keeps running with the old one and says so; **Restart Pi** asks before it
throws the conversation away. `/export`, `/tree` and **Continue in Terminal** are not available.

What incognito does not change: your model server receives the conversation as in any chat (a server may keep its
own logs), Pi saves the model and thinking level you pick as its defaults, MCP servers write their own `mcp.log`, and
files you open from the chat appear in VS Code's recently opened list.

## Attachments and mentions

- The **selection** in the active editor is attached to your next message automatically (a large one is only
  suggested); **Alt+L** (**Ctrl+Cmd+L** on macOS) adds it explicitly. It is pasted into the message as a code block headed by
  `@path#L10-L20`, exactly as the chat shows it.
- The **active file** is offered as a suggestion chip; click it to attach it as an `@path` reference, which Pi reads
  when it needs to.
- Type `@` to mention files and folders, or the selection, the Problems list or terminal output. Paste or
  Shift+drop images (PNG, JPEG, GIF, WebP, up to 10 MB); if the model cannot read images, you are told and the image
  is not sent.
- `/` lists commands: Pi Atelier's own (`/compact`, `/model`, `/mode`, `/tree`, …) plus Pi's prompt templates,
  skills and extension commands, which Pi runs itself.
- `!command` runs a shell command and shows its output to the model; `!!command` runs it without adding it to the
  context.
- While Pi is working, Enter **steers** the current run and Alt+Enter queues a **follow-up**; both can be edited or
  removed in the queue.

Every chip shows its estimated token cost, and a user message has a toggle that shows the text exactly as it was
sent to the model.

## Local models: detection and small context windows

- **Detection** looks at `127.0.0.1` on ports 8080, 9931, 11434, 1234 and 8000, at the servers already in
  `models.json`, at `LLAMA_BASE_URL` / `OLLAMA_HOST` and at `piAtelier.local.endpoints`. The server type is decided
  from its responses, never from its port, so an unrelated web app on port 8000 is not mistaken for a model.
  Automatic detection (when no model is configured, `piAtelier.local.autoDetect`) only looks at this machine.
- **Adding a model** reads the context length the server actually runs with, image input and thinking options, and
  writes an entry to `~/.pi/agent/models.json` only after you have reviewed the diff. Comments and formatting in the
  file are kept. For an endpoint that needs a key, the key used for detection stays in VS Code's secret storage, and
  you must say how Pi gets it: an environment variable (`$NAME`) or a command that prints the key
  (`!cat ~/keys/server.txt`, or a keychain lookup) in `models.json`. Models added to a provider that already points
  at the server keep that provider's key.
- **Health**: a dot next to the model shows whether the server is reachable, still loading, refusing the key, or
  running a different context length than `models.json` says. **Test** and **Deep check** send the key Pi sends
  (the `apiKey` in `models.json`, with `$NAME` taken from Pi's environment and a `!command` run on the check), not
  the key stored for detection, so they fail where the chat would. **Deep check** sends two short requests and
  reports time to first token, tokens per second, whether usage is reported and whether tool calls and thinking
  work, with suggested compatibility settings that you can review and save.
- **Small context windows**: Pi's default compaction keeps up to 20,000 tokens of recent history and reserves
  16,384. Below about 56K tokens that does not fit, and compaction fires again and again. The Models tab proposes a
  per-model `compaction.modelOverrides` entry for Pi's `settings.json`, again as a diff you confirm.
- **Tool output guard**: very large tool results (`read`, `bash`, `grep`, `find`, `ls`, MCP tools) are cut to fit the
  context window. The cut is marked in the result, which you see as well, and the full output is saved to a private
  temporary file (`piAtelier.guard.*`).
- The context meter in the footer shows how full the context is, with **Compact now** and the auto-compaction switch.

## Web search

Pi has no web tools of its own. Pi Atelier adds `web_search` and `web_fetch`, which size their output to the model's
context window and page through long documents.

1. Choose the provider in `piAtelier.web.provider`: **Brave** (default; `piAtelier.web.braveMode` selects the Web
   Search or LLM Context endpoint), **Tavily**, **Exa**, or **SearXNG** (`piAtelier.web.searxngUrl`, no key; its
   `settings.yml` must allow the `json` format).
2. Run **Pi Atelier: Set Web Search API Key…**. The key is stored in VS Code's secret storage. It reaches Pi in a
   one-time file that is deleted as Pi starts, never in Pi's environment, so commands the agent runs cannot read it.
3. Run **Pi Atelier: Test Web Search**.

`web_fetch` refuses local and private network addresses unless `piAtelier.web.allowLocalFetch` allows them, follows
redirects only within the same site (a redirect to another site is reported to the model, and fetching that address
is a new call that is approved like any other), and marks fetched text as untrusted content. If another Pi extension
already provides tools with these names, Pi Atelier leaves them out. This is not a complete network boundary: the
agent's shell commands (in modes that allow them) can still reach the network.

What asks first, in Ask, Auto-edit and Plan (Auto runs every tool without asking):

- `web_search` asks before every search, because the query leaves your machine, unless you turn on
  `piAtelier.approval.autoApproveWebSearch`.
- `web_fetch` opens an address from your messages or from search results without asking, up to 20 pages per run;
  after that, and for an address the model made up, it asks. Domains in `piAtelier.web.allowedDomains` can be fetched
  without asking.

## MCP servers

Pi has MCP support built in; Pi Atelier manages its configuration (`~/.pi/agent/mcp.json`, and `.pi/mcp.json` in
a trusted project) and shows Pi's status. Open it with **Pi Atelier: Manage MCP Servers**.

- See each server's state and tools, and what the directly declared tools cost on every request.
- Enable, disable or remove servers, sign in to servers that use OAuth, and choose how tools are exposed to the model
  (`direct`, `codemode`, `deferred`, `hidden`, per server or per tool). Small local models do best with a few direct
  tools; new servers get defaults that suit the model's context window.
- **Import MCP Servers from Other Apps…** finds the servers you set up in Claude Code, Claude Desktop, Cursor,
  VS Code, GitHub Copilot CLI and Cline, converts them for Pi, and shows the change as a diff. In Restricted Mode it
  offers none of the workspace's own files, and a server that runs files of the workspace can only be added to the
  project's `.pi/mcp.json`, never to every project. **Check status** and the other MCP commands run Pi outside an untrusted
  workspace, so its project servers never start.
- **Add Brave Search MCP Server…** adds the Brave Search MCP server, pinned to one release and run from your home
  folder (`"cwd": "~"`). A user-level server that a package runner (`npx`, `uvx`, `pnpm dlx`, …) starts without a
  folder would run in each chat's project folder, where the project's own packages or registry settings decide what
  runs. Added and imported servers of that kind get `"cwd": "~"`, and the MCP tab flags existing ones and offers the
  same change as a diff.
- Secrets for a server can stay in VS Code's secret storage. They reach Pi as **environment variables**, because Pi
  reads `${VAR}` references from its environment when it connects. Unlike the web search key, they are therefore
  readable by every command the agent runs. For sensitive credentials, use a command reference in `mcp.json` that
  reads your OS keychain instead (for example `!security find-generic-password -w -s my-server` on macOS or
  `!secret-tool lookup service my-server` on Linux): Pi runs it when it connects, and nothing secret is in the file or
  in Pi's environment.
- A stored variable never takes a name that changes how Pi or its tools run (`PATH`, `HOME`, `NODE_*`, `LD_*`,
  `DYLD_*`, `GIT_*`, `PYTHON*`, `BASH_ENV`, Pi's `PI_*` and Pi Atelier's own `PIA_*`, …). An import names each
  variable after the server and the key (`DOCS_API_KEY`), never after the imported key alone.

Changes take effect in running chats once Pi has checked the file; chats restart when a secret they use changes.

## Settings

All settings are under **Pi Atelier** in the Settings editor. Structured settings (models, MCP servers, web search
keys, permission rules) are in **Pi Atelier: Open Settings**.

<details>
<summary><b>All settings</b> (select to expand)</summary>

<!-- generated:settings -->

**Chat**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.chat.preferredLocation` | `secondary` | Where the chat opens by default. The secondary side bar needs VS Code 1.106 or newer; older versions use the activity bar. Values: `secondary`, `primary`, `editor` |
| `piAtelier.chat.density` | `standard` | How much of the agent's activity the transcript shows. Cycle it with `Pi Atelier: Cycle Transcript Density`. Values: `focus`, `standard`, `verbose` |
| `piAtelier.chat.thinking` | `collapsed` | How thinking blocks are shown. Values: `collapsed`, `preview`, `expanded` |
| `piAtelier.chat.sendKey` | `enter` | Which key sends a message. Values: `enter`, `modEnter` |
| `piAtelier.chat.enterWhileStreaming` | `steer` | What the send key does while the agent is working. Alt+Enter does the other. Values: `steer`, `followUp` |
| `piAtelier.chat.pinPrompt` | `true` | Keep the current prompt pinned at the top while scrolling through the answer. |
| `piAtelier.chat.renderMath` | `true` | Render math (`$…$`, `$$…$$`) with KaTeX. |
| `piAtelier.chat.maxContentWidth` | `0` | Maximum width of the transcript column in an editor tab, in pixels. `0` means no limit. |
| `piAtelier.chat.showTimestamps` | `false` | Show the time of each message. |
| `piAtelier.chat.newSessionShortcut` | `false` | Start a new session with Ctrl+N (Cmd+N on macOS), and an incognito session with Ctrl+Shift+N (Cmd+Shift+N), while the chat has focus. |
| `piAtelier.context.meterThreshold` | `0` | Show the context meter once usage reaches this percentage. `0` shows it always. |
| `piAtelier.local.showPerf` | `true` | Show generation speed (tokens per second) and time to first token. |

**Approvals**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.approval.defaultMode` | `ask` | Approval mode of new chats. In an untrusted workspace only `ask` and `plan` are available. Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. Values: `ask`, `acceptEdits`, `auto`, `plan` |
| `piAtelier.approval.notifyWhenHidden` | `true` | Show a notification when the agent needs your decision while the chat is not visible. |
| `piAtelier.approval.autoAllowReadOnlyShell` | `true` | In the Ask and Auto-edit modes, run shell commands that only read inside the workspace (`ls`, `cat`, `grep`, `git status`, …) without asking. Turn it off to approve every shell command. Plan mode always runs these commands. Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. |
| `piAtelier.approval.autoApproveWebSearch` | `false` | Run `web_search` without asking in Ask, Auto-edit and Plan (Auto runs every tool anyway). Off by default, so each search asks: what the model searches for leaves your machine (the query goes to the search provider). Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. |
| `piAtelier.checkpoints.enabled` | `true` | Save files before the agent changes them, so that changes can be rewound. While this is on, edits pass through Pi Atelier in the Auto mode too (they still run without asking). Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. |

**Pi**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.pi.path` † | `""` | Path of the `pi` executable. Leave empty to search `PATH`, the usual install locations and your login shell. |
| `piAtelier.pi.extraArgs` † | `[]` | Extra command-line arguments for Pi, for example `["--provider", "llama-cpp"]`. |
| `piAtelier.pi.env` † | `{}` | Extra environment variables for Pi, added to your login shell's environment. |

**Context**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.context.attachSelection` | `auto` | How the editor selection is attached to the next message. Its text is pasted into the message as a code block headed by `@path#Lx-Ly`, exactly as shown in the chat. Values: `off`, `suggest`, `auto` |
| `piAtelier.context.attachActiveFile` | `suggest` | How the active file is attached to the next message. It is sent as an `@path` reference; Pi reads the file itself when it needs it. Values: `off`, `suggest`, `auto` |
| `piAtelier.context.selectionAutoMaxTokens` | `8000` | Selections larger than this many estimated tokens are offered as a suggestion instead of being attached automatically. Pasted text is also limited by the model's context window and cut with an explicit `[truncated …]` line. |
| `piAtelier.context.respectGitIgnore` | `true` | Leave files matched by `.gitignore` out of `@` search (`files.exclude` always applies). |

**Local Models**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.local.endpoints` † | `[]` | Extra model server endpoints to probe, such as SSH tunnel ports (`http://127.0.0.1:8002`) or a GPU machine on the local network (`http://gpu-box:8080`). `127.0.0.1` on ports 8080, 9931, 11434, 1234 and 8000 is always probed. |
| `piAtelier.local.autoDetect` | `true` | When no model is configured, look for model servers on this machine (loopback only) shortly after startup and offer to add them. Nothing is written without your confirmation. |

**Tool Output Guard**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.guard.enabled` | `true` | Cut very large tool results (`read`, `bash`, `grep`, `find`, `ls`, MCP tools) to fit the model's context window. The cut is marked in the result, which you see too, and the full output is saved to a private temporary file. Chats restart when this changes. Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. |
| `piAtelier.guard.capTokens` | `0` | Largest tool result in (estimated) tokens. `0` sizes it from the model's context window (10 %, between 1000 and 12500). Chats restart when this changes. Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. |

**Web Tools**

| Setting | Default | Description |
| --- | --- | --- |
| `piAtelier.web.enabled` | `true` | Give the agent the bundled `web_search` and `web_fetch` tools. They are left out when another Pi extension already provides tools with these names. Applies to chats started afterwards. |
| `piAtelier.web.provider` | `brave` | Search provider for `web_search`. Keys are stored in VS Code's secret storage: run **Pi Atelier: Set Web Search API Key…**. Values: `brave`, `tavily`, `exa`, `searxng` |
| `piAtelier.web.braveMode` | `web` | Which Brave endpoint `web_search` uses. Values: `web`, `llm-context` |
| `piAtelier.web.searxngUrl` † | `""` | Base URL of your SearXNG instance, for example `http://127.0.0.1:8888` (port 8080 is often taken by llama.cpp). Its `settings.yml` must list `json` in `search.formats`. |
| `piAtelier.web.allowLocalFetch` † | `never` | Whether `web_fetch` may reach this computer and private networks (for example a local development server). The SearXNG instance is always allowed. Values: `never`, `ask`, `always` |
| `piAtelier.web.allowedDomains` | `[]` | Domains whose pages `web_fetch` may load without asking, even when the URL did not come from you or a search result. Subdomains are included. Read from your user settings only: a workspace's `.vscode/settings.json` cannot change it. |

† Machine-scoped: read from your user (or remote) settings only, never from a workspace's settings.

<!-- /generated:settings -->

</details>

## Keyboard shortcuts

On macOS no shortcut uses Option, which types characters on many keyboard layouts. Change any of these in Keyboard
Shortcuts (search for "Pi Atelier").

<!-- generated:keybindings -->

| Command | Keys | When |
| --- | --- | --- |
| Focus Chat Input | Alt+P (macOS: Ctrl+Cmd+P) | Anywhere; pressed in the chat, it returns to the editor |
| Open Chat in New Tab | Alt+Shift+P (macOS: Ctrl+Shift+Cmd+P) | Anywhere |
| Cycle Transcript Density | Ctrl+Alt+O (macOS: Ctrl+O) | The chat has focus |
| Cycle Thinking Level | Alt+T (macOS: Ctrl+Cmd+T) | The chat has focus |
| Focus Pending Approval | Alt+A (macOS: Ctrl+Cmd+A) | An approval is waiting |
| New Session | Ctrl+N (macOS: Cmd+N) | The chat has focus and `piAtelier.chat.newSessionShortcut` is on |
| New Incognito Session | Ctrl+Shift+N (macOS: Cmd+Shift+N) | The chat has focus and `piAtelier.chat.newSessionShortcut` is on |
| Accept Proposed Change | Ctrl+Enter (macOS: Cmd+Enter) | In the diff editor of a proposed change |
| Reject Proposed Change | Ctrl+Shift+Backspace (macOS: Cmd+Shift+Backspace) | In the diff editor of a proposed change |
| Add Selection to Chat | Alt+L (macOS: Ctrl+Cmd+L) | A text editor has focus |

<!-- /generated:keybindings -->

Inside the chat:

| Key                    | Action                                                         |
| ---------------------- | -------------------------------------------------------------- |
| Enter / Shift+Enter    | Send / new line (swap with `piAtelier.chat.sendKey`)           |
| Enter while Pi works   | Steer the current run (`piAtelier.chat.enterWhileStreaming`)   |
| Alt+Enter while Pi works | Queue a follow-up                                            |
| Esc (input empty)      | Stop the agent                                                 |
| Shift+Tab              | Next approval mode                                             |
| `@` / `/` / `!`        | Mention / command / shell                                      |
| `1` `2` `3` `D` `J` `K` Tab | Approval dock (see [above](#approval-modes-and-diff-review)) |

Keys typed while a Japanese (or any other) IME is composing are never treated as send or shortcut keys.

## Privacy and network

**Pi Atelier sends no telemetry** and has no server of its own. It connects only to:

- **your model endpoints**, through Pi (Pi Atelier itself only probes them when you detect servers or check health;
  automatic detection stays on this machine's loopback address);
- **the web search provider you configured**, when the agent calls `web_search`;
- **pages the agent fetches** with `web_fetch`, under the rules above;
- **the MCP servers you configured**, through Pi.

Pi itself is unchanged: its own network behavior is described in Pi's documentation. Your Pi extensions, skills and
prompt templates stay active.

Where things are kept:

| What                                    | Where                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------- |
| Sessions, models, settings, MCP servers | Pi's own files in `~/.pi/agent` (changed only with your consent)        |
| API keys and endpoint keys              | VS Code secret storage                                                  |
| Checkpoints                             | VS Code's extension storage, per workspace (at most 200 MB, oldest first out; kept 30 days) |
| Workspace and user approval rules       | VS Code's extension state, never a file in your repository              |
| What Pi Atelier changed in Pi's files   | The **Pi Atelier** output channel (**Pi Atelier: Show Logs**); never secret values |
| Approval decisions                      | The same output channel: one `approval:` line per call — who allowed or denied it (policy, a rule, you, or Auto mode), why, how long the card waited, and the command, file or page (credentials and URL queries hidden) |
| Incognito chats                         | Nowhere: memory only, and a private temporary folder deleted with the chat ([Incognito chats](#incognito-chats)) |

How secrets reach Pi: the web search key and the approval bridge's token are written to a one-time file that only your
user can read, in a private temporary folder; Pi's extensions read and delete it as Pi starts, before any tool runs.
They are never in Pi's environment, which the agent's commands could read (for example with `ps eww` or
`/proc/<pid>/environ`). MCP variables from secret storage are the exception described under
[MCP servers](#mcp-servers): they are in Pi's environment.

## Security

Pi Atelier decides when Pi may act without asking you, so its limits matter:

- **The approval gate is not a sandbox.** Anything the model reads (a web page, a file in a repository, MCP output)
  can carry instructions: prompt injection. Ask, Auto-edit and Plan narrow what such instructions can do without
  your approval; they cannot rule it out. The read-only shortcut (`piAtelier.approval.autoAllowReadOnlyShell`, on by
  default) and shell rules work by reading a command line the way bash would, and are conveniences, not a security
  boundary. Turn the shortcut off to approve every shell command in Ask and Auto-edit.
- **A program can start another program.** Approving `npm test`, `make` or a script approves whatever it runs.
- **Auto mode runs everything** without asking, as Pi does in its terminal.
- **Open repositories you do not trust in isolation**: a dev container, a virtual machine, or a machine without your
  keys and credentials. Restricted Mode limits Pi Atelier to Ask and Plan, but it is not isolation.
- **Add only MCP servers you trust**: a server runs code on your machine.

Before its first release, Pi Atelier was audited for security, by AI agents rather than an independent third party.
The findings, what was fixed and what remains open are in [docs/security-audit.md](docs/security-audit.md). To report
a vulnerability, see [SECURITY.md](SECURITY.md); please do not open a public issue for it.

## How Pi's principles are kept

Pi's value is that nothing is hidden and that you stay in control. Pi Atelier keeps it that way:

- **Everything sent is visible.** Tool cards have the raw arguments and the raw result, nothing is cut without saying
  so, and long results are loaded on demand rather than dropped. The system prompt and tool list appear as a row with
  their sizes. A user message shows the exact text the model received. Anything Pi Atelier itself adds for the model
  (for example the plan-mode instruction) is a visible message in the chat; messages that an extension marks as
  hidden are shown in the verbose view with a badge.
- **Nothing is written under `~/.pi/agent` without a diff and your consent.** `models.json`, `settings.json` and
  `mcp.json` are shared with the Pi CLI, so every change is shown as a diff, applied only after you click, and logged.
  Pi Atelier never writes `auth.json`, `mcp-auth.json` or `trust.json`.
- **It is still Pi.** Sessions are Pi's session files, the agent is your installed Pi with your extensions and
  configuration, and the Auto mode is Pi's native behavior.

## Troubleshooting

| Problem                                       | What to do                                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| "Pi was not found"                            | Install Pi, or set `piAtelier.pi.path`. On a remote window, Pi must be installed on the remote machine.       |
| "Pi is too old"                               | Update Pi to 1.0.2 or newer (`pi update`, or reinstall).                                                     |
| No model / "set up a model"                   | Start your model server, then **Pi Atelier: Detect Local Model Servers**. Add tunnel ports to `piAtelier.local.endpoints`. |
| The server is down or unreachable             | Check that the server (or SSH tunnel) is running; the banner shows the endpoint and the raw error.           |
| The chat answers `401` / "missing or wrong API key" | Pi sends the `apiKey` of `models.json`, not the key you stored in the Models tab. Set it to `$NAME` or `!command` (**Open models.json**), restart Pi (**Pi Atelier: Restart Pi**), then **Test** the model. |
| Compaction runs again and again               | Accept the small-context proposal in the Models tab, or check that the context length in `models.json` matches the server. |
| Tool calls fail or appear as text             | llama.cpp: start with `--jinja`. vLLM: enable automatic tool choice. Run **Deep check** for suggestions.     |
| Thinking shows up inside the answer           | **Deep check** detects it and suggests the matching compatibility setting.                                   |
| `web_search` says there is no API key         | Run **Pi Atelier: Set Web Search API Key…** for the provider in `piAtelier.web.provider`.                    |
| SearXNG answers 403                           | Add `json` to `search.formats` in its `settings.yml`.                                                         |
| Project MCP servers do not load               | Pi loads `.pi/mcp.json` only for a trusted project; trust it when Pi asks in the chat.                       |
| The MCP tab is read-only                      | Another Pi extension replaced Pi's built-in MCP support; manage servers with that extension.                 |
| Only Ask and Plan are offered                 | The folder is in Restricted Mode, or the chat works outside the workspace; trust the workspace, or open the chat's folder in its own window. |
| Anything else                                 | **Pi Atelier: Show Logs**, and **Pi Atelier: Restart Pi**. Please include the log when you report a problem. |

## How this was built

Pi Atelier was built with AI coding agents. Claude (Anthropic's models, running in Claude Code: Claude Opus 5.5 for
most commits, Claude Fable 5.2 for a few) wrote most of the code, the tests and the documentation, as a team of agents
working in parallel from the design documents in [docs/design/](docs/design/) under the rules in
[docs/TEAM.md](docs/TEAM.md). Those documents stay in the repository as the record of what the agents were asked to
build. Every commit an agent wrote says so in a `Co-Authored-By` line.

The maintainer, [@akahire6](https://github.com/akahire6), decided what to build and how it should behave (the
approval modes and their defaults, what an incognito chat keeps, how new sessions open, which security findings to
fix and how), ran it against real local models, reported the problems met in daily use, and had the code audited
before publishing it. Not every line has been read by a person. The evidence that it works is the test suite (unit,
end to end with the real Pi, VS Code integration, and webview tests with accessibility checks), the live tests
against real models and the [security audit](docs/security-audit.md). Reports of anything that does not work are
welcome.

## Development

The extension is TypeScript: an extension host bundle (esbuild), Pi extensions loaded into Pi with `-e`, and React
webviews (Vite). Start with [docs/architecture.md](docs/architecture.md).

```sh
npm ci
npm run build          # dist/
npm run verify         # type check, lint, unit tests, build
npm run test:e2e       # the real Pi (pinned) against a scripted mock model; no LLM needed
npm run test:webview   # the webview state galleries in Chromium, with axe accessibility checks
npm run dev:webview    # the webview harness and state gallery in a browser
```

Press F5 in VS Code to run the extension. Testing is described in [docs/TESTING.md](docs/TESTING.md), releases in
[docs/RELEASING.md](docs/RELEASING.md). Bug reports and ideas are welcome in the [issue tracker](../../issues);
[CONTRIBUTING.md](CONTRIBUTING.md) covers setting up, the checks before a pull request, the conventions and how to
report a security problem.

## License

[MIT](LICENSE). Pi Atelier bundles open source packages whose licenses are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Pi is a separate project with its own license.
