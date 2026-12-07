# Changelog

All notable changes to Pi Atelier are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Odd minor versions (0.1, 0.3, …) are pre-releases.

## [Unreleased]

### Security

Fixes for the findings of the pre-release security audit of 2026-12-03, summarised in
[docs/security-audit.md](docs/security-audit.md). No released version was affected.

- New setting `piAtelier.approval.autoAllowReadOnlyShell` (user settings only, on by default): turn it off to approve
  every shell command in Ask and Auto-edit. The approval policy now receives its switches from the host; before, the
  read-only shortcut could not be turned off. Plan mode is not affected.
- Shell commands are split on space, tab and newline only, as bash does. A command that holds invisible characters
  (`\r`, `\v`, `\f`, other control characters, bidirectional and zero-width characters, the BOM, line separators,
  or an unusual space such as NBSP outside quotes) is never auto-approved, never matched by an allow rule, and is
  refused in Plan mode. Before, `ls<CR>#; touch x` ran without asking. Approval and tool cards show such characters
  as visible labels (`⟨U+202E⟩`) and the card says why it asks.
- The read-only command list reads option values the way the tools do. git's `-U`/`--unified` take their count
  attached only (`-U3`), so `git diff -U --output=<file>` no longer passes as a read; counts must be numbers; a
  separate value that looks like an option is refused, and every other separate value is also judged as a path;
  options after a file name make the line ask (BSD tools read them as file names); `$'\u…'` is treated as unknown
  (bash 3.2 keeps it as is); `git diff --no-index` is no longer read-only; `git branch` with a name asks unless
  `--list` is given. A differential test runs the allowed lines against the real git, head, grep, cut, stat and du.
- `git -C <folder>` is read-only only when the folder is the working directory itself: another folder shaped like a
  bare repository would have its own config used. Pi's git also runs with `safe.bareRepository=explicit` and
  `core.fsmonitor=false` (through `GIT_CONFIG_COUNT`, after any entries you set), so a repository's config cannot
  start an fsmonitor hook and git refuses a fake bare repository in every mode.
- `.gitattributes`, `.gitmodules`, `.husky/` and `.githooks/` are protected paths: changing them always asks.
- "Allow for this session" no longer offers prefix rules whose further arguments can run code: `git config`,
  `git submodule`, `git apply`/`am`, `git fetch`/`pull`/`clone`, package installs (`npm install`, `pnpm add`, …),
  `docker compose`/`build`, and any `make` or `just` target. They are offered as exact rules.
- MCP variables can no longer change how Pi runs. Importing a `.mcp.json` and moving its values to secret storage
  named each variable after the imported key, so a header called `NODE_OPTIONS` ran code in every Pi process and
  one called `PIA_PROJECT_TRUST` made the bridge trust every project. Variables are now named after the server and
  the key; names such as `PATH`, `NODE_*`, `LD_*`, `DYLD_*`, `GIT_*`, `PI_*` and `PIA_*` are never stored, set or
  derived from a VS Code input; the host's own launch values (web tools, output guard) win over MCP variables; and
  the chat always hands `PIA_PROJECT_TRUST` to the bridge itself, in the one-time file.
- A `${…}` in a shell command is read as one unit, the way bash reads it. Before, `"${x:-'"'}"` ended a quote too
  early and `${x:-a #b}` started a comment, so an allow rule (or a deny rule's check) missed the command on the next
  line. A `${…}` holding quotes, escapes, braces, expansions or separators now always asks.
- Read-only shell lines are judged by what they really read. Globs are expanded the way bash expands them and every
  match is judged, so `cat key*` asks when `key*` matches a link out of the workspace or a secret. `..` after a link
  is judged where it really leads. `diff -r`, `diff` of folders and `ls -LR` are no longer read-only.
- Recursive searches respect the secret files. `grep -r`, `rg`, `git grep` and the `grep` tool on a folder ask when a
  secret file is within their reach (the `grep` tool's `glob` and `rg -g` included; files `.gitignore` excludes are
  out of `rg`'s reach); the card says so. `git show HEAD:.env` counts as reading `.env`. The `read` tool is judged by
  the file Pi actually opens (Pi tries `’` for `'` and other variants of a missing name).
- More files count as secrets: cloud and tool credentials (`credentials.json`, service-account keys, `*.tfstate`,
  `*.tfvars`, `.pgpass`, `.my.cnf`, `*.ppk`, `*.jks`, `*.keystore`, `*.kdbx`, `.boto`, `.s3cfg`, Codex, Copilot,
  Gemini and 1Password CLI credentials) and shell histories (`.bash_history`, `.zsh_history`, …).
- Notifications can no longer carry a link. VS Code turns `[label](command:…)` in a notification into a link that
  runs a command, and the "waiting for your approval" notice quoted the model's command, so a command such as
  `npm install # [Show](command:workbench.action.terminal.sendSequence?…)` showed a button that typed into a
  terminal. Every notification now goes through one function that breaks link syntax and shows invisible characters
  as labels; the approval notice names the tool only; a crash notice gives the exit code, not Pi's stderr; MCP
  sign-in, sign-out and connection errors say "see the log" instead of quoting the server.
- Windows: a path on a network share or a device (`\\server\share\…`, WebDAV, `\\?\…`) is no longer opened
  before you approve. Before, the diff preview and the approval check read or resolved it as soon as the model
  named it, even in Plan mode or when the call was then refused, which can send your Windows credentials to that
  server. File tools on such a path outside the workspace are now refused without opening it; a workspace on a
  share keeps working inside it.
- A chat that works in a folder outside the workspace (a session of another project opened from the Sessions view)
  is treated like an untrusted workspace: only Ask and Plan, no workspace rules, and Pi starts without the
  project's trust. Before, a trusted window gave such a chat Auto mode. The `piAtelier.sessions.*` commands act
  only on sessions the index lists, never on a file and folder named in their argument.
- MCP in Restricted Mode: Pi's `mcp list`/`logout`/sign-in run outside the untrusted workspace, so Pi never starts
  its project servers there (it did when Pi's own trust.json trusted a parent folder), and the MCP tab treats the
  project as untrusted. The import offers none of the workspace's own files and never expands `${workspaceFolder}`;
  in any workspace, a server that runs files of the workspace can only be imported into the project's file.
- The settings page can no longer change Pi's path or extra arguments, turn off checkpoints or the output guard,
  allow local fetches to every address, or set the SearXNG address on its own: the extension asks in a modal dialog
  first, which a script in the page cannot answer. Server names and keys such as `__proto__`, `constructor` and
  `prototype` are refused everywhere a setting is written: an MCP server named `__proto__` used to change
  `Object.prototype` for the whole extension host.
- Deny rules for shell commands compare command names in any case (`TOUCH` runs `touch` on macOS and Windows), and
  in Auto mode a line they cannot see into (an interpreter such as `awk`, `perl`, `python -c`, a wrapper such as
  `caffeinate` or `script`, `git -c`) asks instead of running. While a deny rule covers a read tool, every read goes to
  the extension instead of being allowed by Pi's side alone.
- `read_mcp_resource` is no longer a plain read: it runs without asking only for a URI that `list_mcp_resources`
  returned in the chat, and asks in Plan mode and untrusted workspaces like other MCP tools.
- New setting `piAtelier.approval.autoApproveWebSearch` (user settings only, **off** by default): each web search
  asks, because its query leaves your machine; turn it on to let searches run without asking. A run opens at most 20 pages from search results or your
  messages without asking; the card says why when it asks for more.
- "Allow" for a `web_fetch` now offers the host and the folder of the page (`docs.example.com/guide/…`), not the host
  and all its subdomains. Rules saved before keep their meaning.
- Rewind no longer writes through a symbolic link that appeared since the change (a folder replaced by a link to
  `~/.ssh`, say): it compares where the path leads with where it led when the change was recorded, and never follows
  a link in the last place. A project's `.pi/mcp.json` that links out of the project is not written.
- Formulas in the chat are clipped to their own box: KaTeX could paint over earlier tool cards.
- "Open in Terminal" doubles PowerShell's typographic quotes (`’` ends a single-quoted string there), and Pi and Node
  are looked up only in absolute PATH folders, never through a relative entry such as `node_modules/.bin`.
- Release workflow: no persisted checkout token, no npm cache or install scripts, the Open VSX token only in the
  environment; Dependabot keeps the actions current.
- `piAtelier.web.allowedDomains` now does what it says (pages on those domains are fetched without asking) and is
  read from your user settings only; `piAtelier.web.allowLocalFetch: "ask"` asks in Auto mode too.
- The published build no longer contains the integration-test API or the web tools' endpoint overrides; the webview
  policy adds `base-uri 'none'` and `form-action 'none'`; logs hide any credential option and tokens in sign-in
  output; `/export` opens only the `.html` file Pi wrote in the chat's folder; a `pi` command's output is capped;
  `.gitignore` lists `.env*`, keys and certificates.
- Glob patterns are matched without backtracking. A `.gitignore` line or a `files.exclude` entry such as
  `**a**a…**b` in a repository froze the extension host when you typed `@` (seconds per file name), and so could an
  MCP `toolExposure` pattern; the same matcher now serves the `@` search, the approval rules and secret globs, MCP
  tool patterns and the shell judgement's globs and ignore files, in time proportional to the text.
- Judging a shell command takes bounded time: a read-only line of more than 16 KiB or more than 256 paths asks
  instead of being checked path by path (100 000 operands took about 20 seconds of the extension host).

### Fixed

- Adding models from a server that needs an API key to a new `models.json` provider no longer works without saying
  how Pi gets the key (`$NAME` or `!command`). Before, an empty field wrote the placeholder `apiKey: "none"`, and
  every chat request failed with `401` while the Models tab said the model was fine.
- **Test** and **Deep check** in the Models tab (and **Check Model Health**) send the key Pi sends: the `apiKey` of
  `models.json`, with `$NAME` from Pi's environment and a `!command` run on the check, as Pi does. Before, they used
  the key stored for detection, so they passed while Pi was refused. They now say whether the server refused Pi's
  key or Pi cannot get one (a variable that is not set, a command that failed).
- Plan mode: when Pi's answer asks you something, the card says **Pi is asking you**, the reply field is open and
  focused, and **Send answer** is the main button (Pi stays in plan mode). Before, every answer showed as **Plan
  ready** with **Execute** first and the reply hidden behind **Revise…**, so questions were easy to skip and the plan
  ran unanswered. The reply field is now always shown on the plan card, and the plan-mode instruction tells Pi to
  ask its questions and end the turn before it writes a plan.
- Screen readers: an empty chat no longer announces an empty message feed, and the context meter's accessible name
  now starts with its visible text ("Context 18.4K / 32.8K · 57%"), with the full sentence as its description.

### Changed

- **New Session** (the `+` button of the side bar chat, of a chat tab and of the Sessions view, and Ctrl+N / Cmd+N)
  opens the new session in a new editor tab, in the folder of the chat it was started from. The chat you were in
  keeps its session and keeps working; before, it was replaced (and a working agent had to be stopped first).

### Added

- The approval log: every approval decision is one `approval:` line in the **Pi Atelier** output channel, saying who
  allowed or denied the call (the policy, a rule, you, or the bridge in Auto mode), the reason code, how long the
  card waited for you, and the command, file, page or tool. Your feedback text and tool arguments are not logged;
  credentials in commands and URL queries are hidden, and invisible characters are shown as `⟨U+…⟩`. Before, the log
  did not say what was approved, so a call approved in a hurry could not be checked afterwards.
- **Incognito chats**: **Pi Atelier: New Incognito Session** (the `…` menu of the chat, of a chat tab and of the
  Sessions view; Ctrl+Shift+N / Cmd+Shift+N with `piAtelier.chat.newSessionShortcut`) opens a chat of which Pi
  Atelier and Pi keep nothing on this device. Pi runs with `--no-session`; checkpoints stay in memory; Pi's saved shell output, the
  guard's full outputs and the temporary files of the commands Pi runs go to a private folder deleted with the chat;
  nothing is logged, approvals included; VS Code keeps neither the tab nor its draft, and the tab title never shows
  the prompt. Closing the tab, reloading the window or restarting Pi ends the conversation, so a settings change does
  not restart an incognito chat and **Restart Pi** asks first. `/export`, `/tree` and Continue in Terminal are not
  offered. The model server still receives the conversation, and Pi still saves the picked model as its default.

## [0.1.0] - Unreleased

First preview. Requires VS Code 1.100 or newer and Pi 1.0.2 or newer, installed separately.

### Added

- **Chat for the Pi coding agent.** Pi runs as `pi --mode rpc` with your own extensions, skills and prompt
  templates. The chat opens in the secondary side bar (VS Code 1.106 or newer), in the activity bar, or in any
  number of editor tabs, and is restored after a window reload.
- **Transcript** with streamed Markdown, Shiki highlighting, KaTeX math, CJK-friendly emphasis, thinking blocks,
  three densities (focus, standard, verbose), pinned prompts, and paging for long sessions. Tool cards for `read`,
  `bash`, `edit`, `write`, `grep`, `find`, `ls`, web, MCP and codemode calls, each with the rendered view, the raw
  arguments, the raw result and an estimated token cost. A user message can show the exact text sent to the model.
- **Approval modes**: Ask, Auto-edit, Auto (Pi native) and Plan. An approval dock with keyboard shortcuts, several
  pending approvals, session rules, and feedback that Pi receives with a denial. Edits are previewed with the diff
  that Pi's own edit tool computes, and can be reviewed, changed or rejected hunk by hunk in VS Code's diff editor.
  Plan mode ends with a plan card that runs the plan in Ask or Auto-edit. Read-only shell commands (`ls`, `cat`,
  `git status` …) that read only inside the workspace run without asking.
- **Permissions**: session, workspace and user rules; in an untrusted workspace only Ask and Plan.
- **Checkpoints and rewind**: the previous content of every file Pi changes is saved in VS Code's storage; restore
  the code, rewind the conversation, or both, from any of your messages.
- **Sessions** view (by date, search, other projects, rename, delete to trash) and **Session tree** view (branches,
  filters, labels, continue from here, fork). Sessions are Pi's own files and continue in the Pi CLI with `pi -c`.
- **Composer**: `@` mentions of files, folders, the selection, problems and terminal output; the editor selection
  attached automatically and the active file suggested; images; `/` commands including Pi's prompt templates,
  skills and extension commands; `!` and `!!` shell commands; steering and follow-up messages with an editable
  queue; model and thinking-level pickers; IME-safe keys.
- **Footer** with the run phase, tokens per second, time to first token, model health and a context meter with
  manual and automatic compaction.
- **Pi extension UI**: select, confirm, input and editor dialogs, notifications, status items, widgets and titles.
- **Local models**: detection of llama.cpp, Ollama, LM Studio, vLLM and other OpenAI-compatible servers by their
  responses; `models.json` entries generated from what the server reports (context length, vision, thinking),
  saved only after a diff review; light and deep health checks with compatibility suggestions; compaction tuning
  for context windows under about 56K tokens.
- **Tool output guard** that cuts very large tool results to fit the context window, marks the cut, and keeps the
  full output in a private temporary file.
- **Web tools** `web_search` (Brave Web Search or LLM Context, Tavily, Exa, SearXNG) and `web_fetch` (readable text,
  paging and search within a page), sized to the context window, with keys in VS Code's secret storage, protection
  against local and private addresses, and untrusted-content marking.
- **MCP management** of Pi's `mcp.json`: status, tools and their context cost, enable, disable, remove, tool
  exposure, OAuth sign-in, a Brave Search preset, and import from Claude Code, Claude Desktop, Cursor, VS Code,
  GitHub Copilot CLI and Cline.
- **Settings** view with Models, MCP, Web search, Permissions and Advanced tabs. Every change to a file under
  `~/.pi/agent` is shown as a diff and applied only after confirmation.
- **Get Started** walkthrough, English and Japanese user interface, Restricted Mode support, and remote
  development (the extension runs where Pi and the files are).
- No telemetry.
