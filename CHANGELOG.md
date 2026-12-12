# Changelog

All notable changes to Pi Atelier are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). Odd minor versions (0.1, 0.3, …) are pre-releases.

## [Unreleased]

### Fixed

- With Pi 1.9.1 or newer, a message resent after a rewind and a model change keeps its branch pager. Pi now records
  the system prompt again when the model changes, and that record no longer splits the branch.

## [0.1.1] - 2026-12-08

Security and bug-fix release after a second audit of the public repository, again by AI agents rather than an
independent third party (summary in [docs/security-audit.md](docs/security-audit.md#10-second-audit-after-publication-2026-12-08)).
Everyone on 0.1.0 should update. Requires VS Code 1.100 or newer and Pi 1.0.2 or newer; Pi 1.8.0 or newer is
recommended.

### Security

- **Search globs** (High): the grep tool and `rg --glob`, `-g` and `--iglob` judged a glob that contains `/` against
  the search folder, while ripgrep matches it against its working folder, so a secret file could be read without an
  approval card in every mode. Globs are now judged as ripgrep applies them, and ask when that cannot be decided.
- **MCP servers started through a package runner** (High): the Brave Search preset ran `npx` in each chat's project
  folder, so a repository could supply its own copy of the package (or registry settings) and have it run when a
  chat opened, even in Restricted Mode. The preset is pinned to 2.2.0 and runs from the home folder; user-level
  servers that start through a package runner get `"cwd": "~"` when added or imported, and the MCP tab offers the
  same fix for existing ones.
- Approval gate:
  - a path whose real target cannot be resolved (a dangling or looping link, a very long path, a folder that
    cannot be listed) asks instead of being judged by its text;
  - a call made after an allowed change in the same assistant message that can affect it (a write to an ignore
    file or `.git`, a shell command, an extension or MCP tool) is no longer allowed on the disk as it was before;
  - `git diff` with two folders is judged as reading both folders;
  - prefix rules are offered only for listed subcommands, never cover options that run programs or write elsewhere,
    and the card says that they cover any further arguments. Saved rules for other subcommands no longer apply;
  - protected and secret file names are compared with Unicode case folding, as APFS and NTFS compare them;
  - `grep` with `--exclude` before `--include` is judged as GNU grep reads it, and `jq` filters that reach the
    environment are not read-only;
  - more secret files: `.git/config` (and recursive searches that reach one holding a credential), `.dev.vars`,
    `*.p8`, `auth.json`, `secrets.*` and `.env-*`.
- Approval dock: keys 1, 2, 3 and Esc decide only while focus is on the approval card; a card never allows a
  command whose end it hides; Shift+Tab on the mode pill moves focus instead of switching to a mode that asks less.
- Configuration files are read only when they are small regular files, and an untrusted workspace's
  `.pi/mcp.json` is not read; a symbolic link in `.pi` can no longer send a new project file outside the project;
  checkpoint snapshots read only regular files.
- Pi gets only absolute `PATH` entries; the one-time secrets file and its folder must belong to you and be private;
  links to this computer or the local network ask before opening; making Auto the default mode, allowing local
  fetches and allowing new domains are confirmed in a dialog.
- Incognito chats keep approval rules for the session only, and an extension's editor dialog opens in an in-memory
  document that hot exit does not back up.
- On Windows, the check that keeps an MCP server referring to the workspace out of the user-level `mcp.json` missed
  paths with backslashes.

### Added

- A one-time recommendation to update Pi when it is older than 1.8.0 (older Pi pins dependency versions with
  published advisories).
- Releases carry a build-provenance attestation; the README explains how to check the checksum and the attestation.
- A notice in the chat when the conversation cannot be loaded from Pi.
- CONTRIBUTING.md.

### Changed

- On macOS the keybindings use Ctrl+Cmd chords instead of Option+letter, which types characters on some keyboard
  layouts: Ctrl+Cmd+P (chat), Ctrl+Shift+Cmd+P (open in editor), Ctrl+Cmd+T (thinking level), Ctrl+Cmd+A
  (approvals), Ctrl+Cmd+L (add the selection to the chat). Windows and Linux keep their keys.
- Esc in the empty composer no longer denies a pending approval; it points at the card.
- Deleting checkpoints, API keys or model servers and discarding all pending changes ask first.
- In a multi-root workspace the MCP tab follows the focused chat's folder.
- The mode-change notice uses the picker's mode names, and the Japanese wording and punctuation are consistent.
- THIRD_PARTY_NOTICES lists every bundled syntax grammar and theme with its license (including MPL-2.0 for hcl and
  terraform) and credits code adapted from Pi.
- Releases: tests and packaging run in separate jobs, the tag must be on `main`, a published release is never
  changed, and the VSIX's README and changelog links point at the release's tag. Updated anser, Biome and
  plugin-react; removed an unused dependency.

### Fixed

- Rewind no longer drops changes made to a file between an approval and the call running, or while its conflict
  question was open; it survives a crash halfway, keeps checkpoint content that is still in use, collects the
  checkpoints of every folder, treats two spellings of one path as one file on macOS and Windows, and two windows
  on one folder no longer clash in the checkpoint journal.
- Allow in the chat sends the version edited in the diff editor, a proposal asked again keeps it, and a byte order
  mark no longer counts as an edit.
- Chats no longer grow in memory on every transcript reload.
- Stop pressed while a prompt is being accepted stops the run; Restart Pi during startup works; a response from Pi
  over the size limit fails at once; dialogs of an aborted run close; provisional edit and write previews settle.
- MCP: cancelling the preset save no longer loses the API key; a new `.pi/mcp.json` can be created in a workspace
  opened through a link; every service uses the same Pi agent folder; restoring after a failed save no longer
  overwrites a save made in the meantime.
- Pi's extensions are loaded from a path without Unicode spaces where possible (Windows short paths); otherwise the
  chat explains why Pi cannot start.
- `@` references that contain `@`, `・`, full-width brackets or trailing punctuation are quoted; the Sessions view
  groups many sessions quickly; literal model keys are escaped.
- The Japanese interface no longer shows English tool counts, hunk counts or item names, and English plurals are
  correct.
- A replaced draft can be restored, error toasts and toasts with an action stay until dismissed, a rewind no longer
  times out while its dialog is open, extension dialogs cancel with Esc and cannot expire early when clocks differ,
  the transcript stays at the bottom when the composer grows, the `@` and `/` popups are a combobox that never picks
  a stale result, and rewind, fork and branch are disabled during a run. Several screen-reader fixes.
- The Restricted Mode description says that reads inside the workspace run without asking.
- Development: unit tests run on Windows in CI; end-to-end tests refuse a production build and keep Pi offline;
  test sandboxes and temporary folders are cleaned up; stricter layering and type checks.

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

[Unreleased]: https://github.com/akahire6/pi-atelier/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/akahire6/pi-atelier/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/akahire6/pi-atelier/releases/tag/v0.1.0
