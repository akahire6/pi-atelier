# Changelog

All notable changes to Pi Atelier are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Odd minor versions (0.1, 0.3, …) are pre-releases.

## [Unreleased]

## [0.1.0] - 2026-12-08

First preview. Requires VS Code 1.100 or newer and Pi 1.0.2 or newer, installed separately. Released as a VSIX on
GitHub; not on the Visual Studio Marketplace or Open VSX.

### Added

- **Chat for the Pi coding agent.** Pi runs as `pi --mode rpc` with your own extensions, skills and prompt
  templates. The chat opens in the secondary side bar (VS Code 1.106 or newer), in the activity bar, or in any
  number of editor tabs, and is restored after a window reload. **New Session** opens a new editor tab and leaves
  the chat you were in alone.
- **Transcript** with streamed Markdown, Shiki highlighting, KaTeX math, CJK-friendly emphasis, thinking blocks,
  three densities (focus, standard, verbose), pinned prompts, and paging for long sessions. Tool cards for `read`,
  `bash`, `edit`, `write`, `grep`, `find`, `ls`, web, MCP and codemode calls, each with the rendered view, the raw
  arguments, the raw result and an estimated token cost. A user message can show the exact text sent to the model.
- **Approval modes**: Ask, Auto-edit, Auto (Pi native) and Plan. An approval dock with keyboard shortcuts, several
  pending approvals, session rules, and feedback that Pi receives with a denial. Edits are previewed with the diff
  that Pi's own edit tool computes, and can be reviewed, changed or rejected hunk by hunk in VS Code's diff editor.
  Plan mode ends with a plan card that runs the plan in Ask or Auto-edit; when Pi asks you something instead, the
  card says **Pi is asking you** and the reply field comes first. Read-only shell commands (`ls`, `cat`,
  `git status` …) that read only inside the workspace run without asking (`piAtelier.approval.autoAllowReadOnlyShell`
  turns that off).
- **Approval log**: every approval decision is one `approval:` line in the **Pi Atelier** output channel (who
  allowed or denied the call, why, how long the card waited, and the command, file or page), without your feedback
  text or tool arguments, and with credentials hidden.
- **Incognito chats** (**Pi Atelier: New Incognito Session**): Pi runs with `--no-session`, checkpoints stay in
  memory, Pi's temporary files go to a private folder deleted with the chat, nothing is logged, and VS Code does not
  restore the tab. The model server still receives the conversation.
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
  saved only after a diff review; a server that needs a key asks how Pi gets it (`$NAME` or `!command`); light and
  deep health checks that send the key Pi sends, with compatibility suggestions; compaction tuning for context
  windows under about 56K tokens.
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

### Security

- Before this release the code went through a security audit, by AI agents rather than an independent third party:
  40 findings, among them 2 Critical and 2 High in the shell-command judgement of the approval gate, fixed and
  checked with regression and end-to-end tests. What was found, what changed and what is still open:
  [docs/security-audit.md](docs/security-audit.md).
- `piAtelier.approval.autoAllowReadOnlyShell` (on by default) and `piAtelier.approval.autoApproveWebSearch` (off by
  default, because a search query leaves your machine) are read from your user settings only, so a workspace cannot
  change them. A run opens at most 20 pages from search results or your messages without asking.
- The approval gate is not a sandbox: see "Security" in the README, and report vulnerabilities as described in
  [SECURITY.md](SECURITY.md).

[Unreleased]: https://github.com/akahire6/pi-atelier/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/akahire6/pi-atelier/releases/tag/v0.1.0
