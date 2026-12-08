# Security audit of Pi Atelier 0.1.0 (pre-release)

[English](security-audit.md) | [日本語](security-audit.ja.md)

This page summarises a security audit of Pi Atelier carried out on 2026-12-03, before the first release, and what
was changed because of it. Proof-of-concept code and exact attack inputs are not published here; weaknesses are
described by class, as an advisory would describe them.

> **Who did this.** The audit was carried out by AI agents (Claude, running in Claude Code) at the maintainer's
> request. Most of Pi Atelier's code was also written by AI agents, and so were the fixes described below; the
> maintainer made the product decisions (defaults, what to leave as designed). **This is not an independent
> third-party audit.** The agents were told to act as outside auditors and to assume the code had not been reviewed
> carefully, and each finding was checked by a different agent from the one that reported it, with a reproduction
> test wherever the platform allowed. Still, the same kind of tool that wrote the code also reviewed it. Read the
> results with that in mind.

## 1. Summary

- **What**: version 0.1.0, which had never been published and had no users. Nobody was affected. Because no
  affected version was released, no advisories or CVE IDs were issued.
- **Findings**: 40 (2 Critical, 2 High, 7 Medium, 18 Low, 11 Info) and 1 that could not be verified.
- **The serious ones**: all four Critical and High findings were in the approval gate's judgement of shell
  commands. A model following a prompt injection could run commands, or read and write files, without any approval
  card being shown: in the default Ask mode, and for one finding even in Plan mode. The audit report concluded
  that the code should not be published in that state.
- **Fixes**: the report's fix plan (steps 0 to 12) was completed the same day, one commit per step. While preparing
  the publication, the `web_search` auto-approval was turned off by default and the GitHub Actions were pinned to
  commit SHAs.
- **Status now**: 38 findings fixed; 1 accepted as designed (A-13); 1 open, waiting for an upstream fix (UP-1); the
  unverified one (B-11) unchanged. Two of the fixed findings (B-1, C-4) are Windows-only: they were fixed and
  unit-tested; since 0.1.1 CI runs the unit tests on Windows too, but the attacks themselves were not reproduced on
  Windows.
- **Second audit**: on 2026-12-08, after the repository became public, a second review of the whole repository
  found 2 High and several Medium issues, fixed in 0.1.1 and published as advisories: see
  [§10](#10-second-audit-after-publication-2026-12-08).
- **What this does not mean**: the approval gate is not a sandbox. It reduces the risk of prompt injection; it
  cannot remove it (see [§8](#8-advice-for-users)).

## 2. Scope and method

### What was audited

The whole repository at version 0.1.0: the VS Code extension host, the React webviews, the extensions Pi Atelier
loads into Pi (the approval bridge, the guard and the web tools), and the shared approval logic.

| Area                                 | Included                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| Approval gate and shell judgement    | Approval modes, rules, the read-only shell shortcut, path and secret checks, the bridge in Pi |
| Host trust boundaries                | Workspace Trust and Pi's own project trust, MCP configuration and import, secrets handed to Pi, the settings webview, notifications, checkpoints and rewind, locating Pi and Node |
| Webview                              | XSS, Content Security Policy, how approval cards, Markdown and math are rendered              |
| Web tools                            | SSRF in `web_fetch`, data leaving through `web_search` and fetched URLs                       |
| MCP                                  | Server configuration, import from other tools, tool hints, resources                          |
| Secrets                              | Where API keys and tokens are stored, how they reach Pi, logs                                  |
| CI and release                       | GitHub Actions workflows, packaging                                                           |
| Dependencies and git history         | Known advisories, package signatures, secrets and personal data in every commit               |

Assumptions: the main threat is prompt injection through content the model reads (web pages, files in the
repository, MCP output); the user is not the attacker; a malicious repository may still be trusted by the user;
settings are at their defaults.

### How

1. **Attack-surface inventory**: entry points, data stores and where secrets live, trust boundaries, places that
   handle personal data.
2. **STRIDE threat model** for each entry point and data flow.
3. **Checklists**: IPA's "How to Secure Your Web Site" (安全なウェブサイトの作り方, 11 items); checks the IPA list
   does not cover (authorization, SSRF, deserialization, prototype pollution, resource exhaustion, logging, error
   handling, and LLM-specific risks: prompt injection, tool permissions, how model output is used); and problems
   common in AI-generated code (hard-coded secrets, unfinished authorization, client-side-only checks, validation
   by regular expression, `eval`, deprecated APIs).
4. **Three code reviews in parallel**: (A) the approval gate and shell judgement, (B) host trust boundaries,
   (C) webview, operations and the IPA items.
5. **Automated tools**: semgrep (default rule set), gitleaks (the full git history, and the build output and
   package), osv-scanner, trivy (file system and configuration), `npm audit`, `npm audit signatures`, exiftool on
   every image, and a check that each direct dependency exists on npm and points at its upstream repository.
6. **Proof-of-concept tests**: 44 test files, written and run by a different agent from the one that reported each
   finding. They exercise the decision logic, the real tools (bash, git, the BSD tools of macOS) and, for the
   Critical and High findings, the whole product end to end: a real Pi 1.0.2 with the built bridge extension and
   the real host session, driven by a mock model that returned the attacker's tool call. Everything ran in a local
   sandbox with temporary home and agent folders, no real model and no external hosts.
7. **Git history review**: every commit, for secrets, personal data, risky files and image metadata.

### What could not be checked

- **Windows**: B-1, C-4 and the Windows part of B-10 were analysed and tested with spies and string tests, not run
  on a Windows machine.
- **Linux with GNU tools and bash 5**: A-4 appears not to apply there; A-5 was not measured; A-1 applies on every
  bash version.
- **Clicking a notification link in a running VS Code** (B-2): reproduced with the link parser bundled in VS Code
  1.148, not by clicking.
- **Real models**: whether a real model follows such an injection and copies invisible characters exactly was not
  tested; a mock model played that part.
- **Tools that were not installed**: ripgrep, fd, eza, tree, PowerShell, fish.
- **Pi's internals** beyond excerpts (MCP OAuth handling, code mode, hook order).
- **Parts not reviewed**: requests made while detecting and probing local model servers, the robustness of the
  session index parsers, regular expressions inside the syntax highlighter, most of the editor-integration code.
- **GitHub-side settings** (environment and tag protection, trusted publishing): the repository had no remote yet.

## 3. Results

### Counts

| Severity   | Count | IDs                                                                                         |
| ---------- | ----- | ------------------------------------------------------------------------------------------- |
| Critical   | 2     | A-1, A-2                                                                                    |
| High       | 2     | A-3, A-4                                                                                    |
| Medium     | 7     | A-5, A-6, A-7, B-1, B-2, B-5, C-1                                                           |
| Low        | 18    | A-8, A-9, A-10, A-11, A-12, A-14, B-3, B-4, B-6, B-7, B-8, B-9, B-10, C-2, C-4, C-5, C-6, R-1 |
| Info       | 11    | A-13, A-15, B-13, B-14, B-15, C-3, C-7, C-8, C-9, R-2, UP-1                                 |
| Unverified | 1     | B-11                                                                                        |

38 findings were confirmed by a reproduction; 2 (B-1, C-4, both Windows-only) were rated "likely" because they
could not be run on the audit machine. ID prefixes: A = approval gate and shell judgement, B = host trust
boundaries, C = webview, operations and other, R = ReDoS, UP = upstream (Pi itself). Severities take the
preconditions into account; a few were lowered for that reason (noted in the table).

### What was already sound

- **No XSS was found.** Raw HTML in Markdown is shown as text; math is rendered with KaTeX's `trust` off, and 45
  hostile inputs produced no injection; syntax highlighting and ANSI colours are built as React elements. The CSP
  is `default-src 'none'` with scripts allowed only by a per-page nonce, and command links are disabled.
- **Messages from the chat webview are validated by the host against a strict schema.** (The settings webview's
  messages were checked more loosely; see B-6 and B-7.)
- **Every child process the extension itself starts uses `shell: false`.**
- **SSRF defences held**: `web_fetch` refused 21 notations of local and private addresses, DNS answers that change,
  redirects and DNS rebinding, before any connection reached the target.
- **Secrets**: API keys live in VS Code's secret storage and reach Pi in one-time files readable only by the user,
  deleted when read. The bridge between Pi and the extension authenticates both ways with a random token and
  refuses when that fails.
- **Dependencies**: no known advisories in what the extension package bundles; every package signature valid;
  every direct dependency real and matching its upstream repository.
- **Git history**: no secrets and no personal data. Every gitleaks match was a dummy value in a test; the only
  e-mail addresses are third-party licence notices and public npm package metadata; no `.env`, key, database or
  log file was ever committed; images carry no EXIF, GPS or author metadata.

### Findings

"Step N" refers to the fix steps in [§5](#5-fix-steps).

| ID   | Severity | CWE | Weakness and impact | Status |
| ---- | -------- | --- | ------------------- | ------ |
| A-1  | Critical | 436, 184, 78 | The shell lexer treated certain control and Unicode space characters as word separators, while bash treats them as ordinary characters in a word; a line the judgement read as one read-only command and a comment ran further commands with no approval card, in the default Ask mode. Also bypassed allow and deny rules. | Fixed (step 1) |
| A-2  | Critical | 88, 73, 22, 78 | The read-only allow-list thought a `git diff` option took the next word as its value, but git accepts that value only attached; git read the next word as another option, one that writes files. Arbitrary file read and write, and command execution through git configuration, in Ask, Auto-edit and also Plan mode. | Fixed (step 2) |
| A-3  | High     | 829, 78 | An auto-approved read-only git command could be pointed at a folder in the repository laid out as a bare repository, whose own configuration runs a program. In Auto-edit the model could create that folder itself without approval. | Fixed (step 3); one remainder, see [§7](#7-open-items-and-known-limits) |
| A-4  | High (macOS) | 436, 88, 22 | The allow-list assumed GNU option parsing. macOS's BSD tools stop reading options at the first file name and treat some option values as optional, and the bash shipped with macOS leaves some escapes unexpanded; what the judgement took for an option value could name any file, so files outside the workspace (private keys, for example) were read without approval. | Fixed (step 2) |
| A-5  | Medium (lowered from High) | 436, 78 | Quotes inside a `${…}` expansion within double quotes were tokenised differently from bash, so a line covered by an allow rule could carry a second command; also bypassed deny rules in Auto mode. Lowered because allow rules could only be created per session at the time. | Fixed (step 5) |
| A-6  | Medium   | 59, 22 | Paths were judged as written: globs were not expanded and `..` after a symbolic link was resolved as text. Links committed to a repository let auto-approved reads, and the built-in `read` tool's alternative file names, reach files outside the workspace. | Fixed (step 5) |
| A-7  | Medium   | 184, 200 | The secret-file check did not cover recursive searches, globs, `<rev>:<path>` arguments to git, or the `glob` of the built-in `grep` tool, and its list of secret file names was short; secrets could be read without approval. | Fixed (step 5) |
| A-8  | Low (lowered from Medium) | 184, 178 | Deny rules for shell commands could be bypassed with a different letter case, with wrappers that start another program, with interpreters and with git's per-command configuration; deny rules for reads did not reach the bridge's own auto-approval. Lowered because there was no UI for deny rules at the time. | Fixed (step 11); deny rules remain a convenience, not a boundary |
| A-9  | Low      | 88 | An option-value disagreement in `git branch` let an auto-approved line create a branch, also in Plan mode. | Fixed (step 2) |
| A-10 | Low      | 862 | `read_mcp_resource` was treated as a read-only built-in tool and sent any URI to an MCP server without approval, in every mode. | Fixed (step 11) |
| A-11 | Low      | 400 | Before asking, the judgement resolved every operand of a command synchronously; one very long line could block the extension host for tens of seconds. | Fixed (step 7) |
| A-12 | Low      | 183 | The approval dock offered prefix "always allow" rules for commands that change configuration or install packages; once accepted, such a rule allowed a configuration change that runs a program. | Fixed (step 3) |
| A-13 | Info     | — | MCP tools whose server declares them read-only and closed-world run without approval in Ask and Auto-edit. The hint is the server's own claim. | Accepted as designed, see [§7](#7-open-items-and-known-limits) |
| A-14 | Low      | 201 | `web_search` ran without approval in every mode, and URLs from search results could be fetched without approval: a low-bandwidth channel for data to leave the machine. | Fixed (step 11, and the default turned off while preparing the publication) |
| A-15 | Info     | — | The host did not pass the approval policy its switches: the read-only shell shortcut could not be turned off, and the local-fetch setting was ignored (on the safe side). | Fixed (step 0; the local-fetch part in step 12) |
| B-1  | Medium (Windows, likely) | 522, 400 | On Windows, a file path on a network share was checked and resolved on disk before the approval was shown, even in Plan mode and for calls that would be refused, which can send the user's NTLM credentials to a remote server. | Fixed (step 7); not run on Windows |
| B-2  | Medium   | 74, 116 | Text from the model, MCP servers or process output was put into VS Code notifications, which render Markdown-style command links; a fake link in a notification could run a terminal command when clicked. | Fixed (step 6) |
| B-3  | Low      | 863 | In a workspace VS Code did not trust, the MCP management commands ran Pi in the repository folder, so Pi's own trust of a parent folder could start the project's MCP server. | Fixed (step 8) |
| B-4  | Low (lowered from Medium) | 829 | In Restricted Mode the MCP import offered servers defined in the repository and could write a repository program's absolute path into the global configuration, where it then ran. Lowered because it takes three explicit steps and the diff shows the command. | Fixed (step 8) |
| B-5  | Medium (could be High) | 15, 454, 94 | Importing an MCP configuration from the repository turned its key names into environment variable names for Pi. Names that change how Node or Pi runs gave code execution at every Pi start and could mark later projects as trusted. | Fixed (step 4) |
| B-6  | Low (lowered from Medium) | 1321, 94 | Prototype pollution in the configuration editor, reachable from the settings webview, could pollute the whole extension host and lead to code execution. Needs script execution in the webview, which was not found. | Fixed (step 10) |
| B-7  | Low      | 862 | The settings webview could change settings that run code (Pi's path, extra arguments, turning the guard off) without a confirmation from the host. Same precondition as B-6. | Fixed (step 10) |
| B-8  | Low      | 59, 367 | Rewind and configuration writes followed symbolic links; if a folder was replaced by a link after an edit, restoring wrote outside the workspace. | Fixed (step 11) |
| B-9  | Low      | 863, 20 | A chat working in a folder outside the trusted workspace was offered every mode including Auto, and the session commands accepted forged arguments. | Fixed (step 8) |
| B-10 | Low      | 427 | Relative entries in `PATH` could make the extension run a program from the repository while locating Pi (and, on Windows, Node). | Fixed (step 11); the Windows part not run on Windows |
| B-11 | Unverified | — | "Open in Terminal" quotes for fish as if it were a POSIX shell, and fish treats backslashes in single quotes differently. No way was found for an attacker to put such a character into a session path. | Open: not reproduced, not changed |
| B-13 | Info     | — | Logs masked only one API-key option; sign-in output was logged in full. | Fixed (step 12) |
| B-14 | Info     | — | The file path Pi returned for an HTML export was opened without validation. | Fixed (step 12) |
| B-15 | Info     | — | Output of the MCP helper processes was buffered without a limit. | Fixed (step 12) |
| C-1  | Medium   | 451, 1007 | Bidirectional control characters in a shell command made the approval card show the command in a different order from the one bash runs, so a harmful part could look like a comment. | Fixed (step 1); one part kept by design, see [§7](#7-open-items-and-known-limits) |
| C-2  | Low      | 451, 1021 | Math in a model reply could be drawn over earlier tool cards and hide what had run. | Fixed (step 11) |
| C-3  | Info     | — | `piAtelier.web.allowedDomains` was documented but not used by the policy; the settings page copied a workspace value into global settings; one local-fetch choice was ignored in Auto mode. | Fixed (step 12) |
| C-4  | Low (Windows, likely) | 78 | "Open in Terminal" quoting for PowerShell did not double typographic single quotes, so a crafted folder name could end the string and run a command. | Fixed (step 11); not run on Windows |
| C-5  | Low      | 200 | Domain allow rules matched every subdomain and every path, so data could leave in the host name or query of an allowed domain. | Fixed (step 11); remainder in [§7](#7-open-items-and-known-limits) |
| C-6  | Low      | 829 | Workflows that hold publishing credentials referenced third-party actions by tag; also persisted checkout credentials, used caches and ran install scripts in the release build. | Fixed (step 11; actions pinned to commit SHAs while preparing the publication) |
| C-7  | Info     | — | The test API and test-only endpoint overrides were present in the production bundle (enabling them needed an environment variable). Includes B-12. | Fixed (step 12) |
| C-8  | Info     | — | The CSP had no `base-uri` or `form-action`. | Fixed (step 12) |
| C-9  | Info     | — | `.gitignore` did not exclude `.env` files and keys; a locally built package was out of date. | Fixed (step 12); the package is rebuilt by the release workflow |
| R-1  | Low      | 1333 | Backtracking wildcard matching of `.gitignore` and `files.exclude` patterns: a crafted pattern in a repository could freeze the extension host when the user typed `@`, also in Restricted Mode. | Fixed (step 9) |
| R-2  | Info     | — | The same weakness in MCP tool-exposure patterns. | Fixed (step 9) |
| UP-1 | Info     | — | Pi itself (1.0.2 to 1.7.0) depends on packages with known advisories: `cross-spawn` (GHSA-ghv9-86vm-4v8m, Windows), `minimatch` (GHSA-cf2h-pxjq-68xw) and `undici`. They are not in Pi Atelier's package. | Open (upstream) |

### The IPA checklist

| #   | Item                         | At the audit                                                                       | Now                                |
| --- | ---------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------- |
| 1   | SQL injection                | Not applicable (no database)                                                       | —                                  |
| 2   | OS command injection         | **Not handled**: the extension's own processes were safe, but the approval gate was bypassed (A-1, A-2, A-3, A-5); PowerShell quoting (C-4) | Fixed (steps 1, 2, 3, 5, 11)       |
| 3   | Path traversal               | **Not handled**: A-2, A-4, A-6, A-7, B-8                                           | Fixed (steps 2, 5, 11)             |
| 4   | Session management           | Not applicable to web sessions; the bridge's token authentication was sound        | —                                  |
| 5   | Cross-site scripting         | Handled                                                                            | CSP tightened further (step 12)    |
| 6   | CSRF                         | Not applicable (no HTTP server, no URI handler)                                    | —                                  |
| 7   | HTTP header injection        | Handled                                                                            | —                                  |
| 8   | Mail header injection        | Not applicable                                                                     | —                                  |
| 9   | Clickjacking                 | Not applicable (VS Code owns the webview frames); drawing over cards inside a webview is C-2 | C-2 fixed (step 11)       |
| 10  | Buffer overflow              | Not applicable (no native code shipped)                                            | —                                  |
| 11  | Access control               | **Not handled**: approval bypasses (A-1 to A-7), gaps between VS Code's and Pi's trust (B-3, B-4, B-5, B-9) | Fixed (steps 0 to 5, 8) |

Beyond the IPA list: SSRF, cryptography and randomness, logging, error handling and image uploads were sound;
prototype pollution (B-6), resource exhaustion (R-1, A-11, B-1, B-15), writes in Plan mode (A-2, A-9) and the
LLM-specific risks (A-1 to A-7, C-1, C-2, A-14, C-5) were not, and are covered by the fixes above.

## 4. Root cause and lesson

### Two readings of one command line

Before Pi runs a tool, Pi Atelier decides whether to ask you. For shell commands it has a shortcut: when every
command on a line is on a read-only allow-list (`ls`, `cat`, `grep`, `git status` and the like) and reads only
inside the workspace, the line runs without an approval card. To decide that, the extension reads the line with its
own hand-written bash lexer, then checks each command and option against its own model of how that tool reads its
arguments.

Then bash, git and the BSD tools read the same line again, their own way. Wherever the two readings differ, the
judgement approves something harmless and something else runs. The two Critical, the two High and three of the
Medium findings (A-1 to A-7) are seven independent disagreements found in one pass: which characters separate
words (A-1), whether an option takes the next word as its value (A-2, A-4, A-9), what a folder handed to git brings
with it (A-3), how quotes nest inside `${…}` (A-5), and judging globs, links and recursive searches by their text
instead of by what is on disk (A-6, A-7). A second gap made it worse: the shortcut could not be turned off (A-15).

The code had been written by AI agents and passed its own tests. Those tests were also AI-written and covered the
inputs their author had in mind; none compared the judgement with the real bash, git and tools, and none tried
inputs chosen to make the two readings disagree. The audit looked for exactly such inputs and ran them through both
the judgement and the real programs; that is how these seven were found and confirmed. The lesson for this
project: a security decision that re-implements another program's parser needs differential tests against that
program, written by someone trying to break it.

### How it was fixed

1. **A switch.** `piAtelier.approval.autoAllowReadOnlyShell` turns the shortcut off in Ask and Auto-edit. It is read
   only from user settings, so a repository cannot change it. The maintainer kept its default **on**, and Plan mode
   keeps running read-only lines whatever the setting says, so the following fixes were required, not optional.
2. **Split words like bash.** Only space, tab and newline separate words. A line containing invisible characters
   (control, bidirectional or zero-width characters) or unusual spaces outside quotes always asks, is never offered
   an "always allow" rule, and the approval card shows each such character as a visible label like `⟨U+202E⟩`.
3. **Typed option values.** Each option the allow-list knows has a type, the way the tool reads it: a count must be
   a number; an option that only takes an attached value never takes the next word; a separate value that starts
   with `-` is refused; an option after a file name asks unless the tool really accepts it there; and separate
   values are also judged as paths, as a backstop. `git diff --no-index`, `diff -r`, `ls -LR` and `git -C` to
   another folder are no longer read-only.
4. **Judge what is on disk.** Globs are expanded the way bash expands them and every match is judged; `..` after a
   link is judged where it really leads; recursive searches walk the folder and ask when a secret file is within
   reach; the list of secret file names was extended.
5. **Never trust what cannot be parsed.** A `${…}` with quotes or separators inside, Unicode escapes that the
   shell may leave unexpanded, a glob that cannot be expanded within limits, a folder too large to scan, a line
   longer than 16 KiB or naming more than 256 paths: each of these asks.
6. **Defence below the parser.** Pi's git runs with settings that refuse implicit bare repositories and turn off
   the file-system-monitor hook; writes to git's side files (`.gitattributes`, `.gitmodules`, hook folders) always
   ask; "always allow" prefix rules are no longer offered for commands that change configuration or install
   packages.
7. **Differential tests.** A test suite runs more than 200 command lines through the judgement, then runs every
   line it would approve with the real bash, git and tools in a throwaway folder, and fails if anything changed or
   a secret or outside file was printed. Against the code before the fixes it caught every A-2, A-4 and A-9 input;
   after the fixes it passes. Another suite checks the git hardening with the real git.

### Why the shortcut is still a convenience

The allow-list has to agree with bash and with every listed tool, on every operating system and version, including
options those tools add in the future. The audit and the differential tests cover macOS (its bash 3.2 and BSD
tools) and the GNU tools where they were installed; nothing proves there is no eighth disagreement. The shortcut
saves you approval prompts; it is not what keeps you safe. The README says the same of shell rules: they are a
convenience, **not a security boundary**. If you want to approve every shell command in Ask and Auto-edit, turn the
setting off.

## 5. Fix steps

Each step is one commit; `git show <commit>` shows what it changed.

| Step | Commit | Subject | Findings |
| ---- | ------ | ------- | -------- |
| 0 | 81cf6ea | Approvals: a setting for the read-only shell shortcut, and pass the policy its switches | A-15 |
| 1 | 92e0723 | Shell judgement: split words like bash, and never auto-approve invisible characters | A-1, C-1 |
| 2 | 45c07dc | Shell judgement: give option values a type, the way the tools read them | A-2, A-4, A-9 |
| 3 | 79b78cd | git: no -C into other folders, harden Pi's git, protect git's side files, no risky prefix rules | A-3, A-12 |
| 4 | 0023e54 | MCP variables: never a name that changes how Pi runs; the host decides PIA_PROJECT_TRUST | B-5 |
| 5 | 5ab6f9e | Shell judgement: read ${…} as bash does; judge globs, links and searches by what is on disk | A-5, A-6, A-7 |
| 6 | 7d0c4dc | Notifications: no links from what the model or a process wrote | B-2 |
| 7 | 8ea627e | Windows network paths: never opened before approval; bounded shell judgement | B-1, A-11 |
| 8 | b715d78 | Trust: MCP commands and imports respect Restricted Mode; chats outside the workspace are untrusted | B-3, B-4, B-9 |
| 9 | aecef7a | Globs: one non-backtracking matcher for every wildcard | R-1, R-2 |
| 10 | 3c51b10 | Settings: no prototype keys anywhere; a host modal before changes that run code | B-6, B-7 |
| 11 | 45bedda | Low findings: deny rules, MCP resources, web search, page rules, rewind links, math, quotes, PATH, CI | B-8, A-8, A-10, A-14, C-5, C-2, C-4, C-6, B-10 |
| 12 | 200a27c | Info findings: no test hooks in the published build, stricter CSP, web settings in the policy, safer logs and exports | C-7, C-8, C-9, C-3, B-13, B-14, B-15 |

What some of the non-shell steps changed, briefly:

- **Step 4**: environment variable names that change how Node, Pi, git or a shell runs are never stored or passed
  as MCP variables (suggested names get an `MCP_` prefix instead); the import never uses a raw key name as a
  variable name;
  values the host manages always win, and the project-trust decision reaches Pi in a one-time file, not the
  environment.
- **Step 6**: every notification goes through one wrapper that breaks link syntax and labels invisible characters;
  the approval notification names only the tool; crash notices show only the exit code or signal; MCP error text
  goes to the log.
- **Step 7**: network and device paths are never touched before approval; file tools on such a path outside the
  workspace are refused, and shell lines naming one ask.
- **Step 8**: in an untrusted workspace, MCP commands run Pi from the home folder, project trust counts as off and
  the import offers nothing from the workspace; a chat working outside the workspace gets only Ask and Plan.
- **Step 9**: every wildcard is matched by one matcher whose time grows with text length times pattern length;
  it was compared with the old regular expressions on about 2,000 random patterns.
- **Step 10**: `__proto__`, `constructor` and `prototype` are refused in every configuration write; settings that
  run code need a confirmation dialog from the host.

## 6. Verification

- **Proof of concept first.** In each step, the proof of concept was first turned into a regression test in the
  product's test suite and run against the code before the fix, to confirm that the attack succeeded there. Only
  then was the code fixed and the expectation reversed. The proof-of-concept code itself is not published; the
  regression tests derived from it are in the repository (for example `src/shared/approval.security.test.ts`,
  `test/unit/shell-differential.test.ts`, `test/unit/git-hardening.test.ts` and the `*.security.test.ts` files).
- **End-to-end tests with the real Pi** were added for A-1, A-2, A-3, A-5, A-6, A-7, A-15 and B-5. Each checks on
  the real stack that the attack no longer takes effect: an approval card appears, the call is refused, or git
  refuses the planted configuration.
- **Full test runs after every step.** `npm run verify` and `npm run test:e2e` passed after each step; at the end of
  step 12 that was 2833 tests in 150 files, and 112 end-to-end tests in 15 files.
- **Final sweep of all proof-of-concept tests**, run against the code at the end of step 12 (before the
  `web_search` default was changed): **151 tests; 73 now fail and 78 pass.**
  - The 73 that fail are the tests asserting that an attack succeeded: the attacks are blocked.
  - The 78 that pass are:
    - controls that check normal behaviour is unchanged;
    - execution-layer tests that run bash, git, the BSD tools, KaTeX or Pi directly, without going through Pi
      Atelier: they show how those programs behave, which the fixes do not change;
    - lower-layer tests whose fix lives in how the session wires the parts together (three for C-3, the read deny
      rule of A-8), and which are covered by session tests instead;
    - items left unchanged at that time (A-14, part of C-5, A-13) or on purpose (A-3 in Auto-edit, part of C-1);
    - one added test asserting the fixed rendering of C-1, and one sanity test;
    - display-only tests without assertions (part of C-5, the SSRF cases).

## 7. Open items and known limits

**Decided while preparing the publication**

- **`web_search` auto-approval (A-14)**: `piAtelier.approval.autoApproveWebSearch` now defaults to **off**, so each
  search asks (except in Auto mode, where everything runs). Together with step 11 (the setting itself, and at most
  20 fetches of search-result URLs per run without asking), A-14 counts as fixed. Commit b07e861.
- **GitHub Actions pinned to commit SHAs** (the rest of C-6): done, with Dependabot to keep them up to date. Commit
  985c8b7.
- **A-13, MCP tool hints: unchanged, accepted as designed.** An MCP tool whose server declares `readOnlyHint: true`
  and `openWorldHint: false` runs without approval in Ask and Auto-edit. In Plan mode and in untrusted workspaces the
  hints are not trusted and the call asks. The audit suggested trusting the hints only for servers you explicitly
  allow; this was not done because it is the documented design and would change the experience of everyone who uses
  MCP. A server that lies about its hints can therefore run such a tool without a prompt in those modes: add only
  MCP servers you trust.
- **Asynchronous path resolution with a timeout** for the approval judgement: not planned. Step 7 replaced it:
  network and device paths are never touched before approval, and the work per judgement is capped. What remains
  is availability only: a path that looks local but sits on a network mount (a mapped drive, a network mount on
  macOS or Linux) can still make the extension host wait while it is resolved.

**Still open, or left on purpose**

- **A-3 in Auto-edit**: a folder laid out like a git directory is not itself protected from writes. `git -C` into
  it asks, and Pi's git refuses implicit bare repositories, so it does not run from the chat; if you enter such a
  folder in your own terminal and run git there, its configuration can still run.
- **C-1, raw text**: the approval card shows invisible characters as labels, but the command that is copied and run
  is the raw text, unchanged.
- **C-5**: new domain rules match the exact host and a path prefix. Rules saved before the fix and
  `piAtelier.web.allowedDomains` still cover subdomains, as documented, and any allowed URL can carry data in its
  path or query.
- **Deny rules (A-8)** narrow what runs without asking; a program can always start another program, so they are not
  a guarantee.
- **B-11** (unverified): not reproduced and not changed.
- **Windows-only findings B-1 and C-4** (and the Windows part of B-10): fixed in code and covered by unit tests with
  spies and string checks, which CI runs on Windows since 0.1.1; the attacks themselves (a network share, a
  PowerShell terminal) were not reproduced on Windows.
- **UP-1**: fixed upstream in Pi 1.8.0; Pi Atelier recommends it (see [§10](#10-second-audit-after-publication-2026-12-08)).

**Other limits recorded during the fixes**

- Files committed to git history: `git log -p` or `git show <commit>` can print a secret file that was once
  committed, because the judgement sees only current file names.
- A user's own ripgrep configuration file can widen what `rg` reads beyond what the judgement assumes.
- The list of reserved environment variable names (step 4) is a deny list; the main defences are that raw key names
  are never used and that host-managed values win.
- GNU and BSD option differences are handled by strict option order, typed counts and the path backstop, not by
  separate allow-lists per operating system.
- Git settings that only a configuration file can set (external diff, textconv, filters) rely on the protection of
  configuration files rather than on overrides.
- Prefix rules for test runners, linters and compilers (vitest, jest, eslint, tsc, pytest and the like) are still
  offered; these tools run the repository's code anyway.

## 8. Advice for users

- **The approval gate reduces the risk of prompt injection; it cannot eliminate it.** Anything the model reads (a
  web page, a file in a repository, MCP output) can contain instructions. Read approval cards before you allow them.
- **A program can start another program.** Approving `npm test`, `make` or a script approves whatever it runs. Allow
  and deny rules match command lines, not behaviour.
- **Auto mode runs everything** without asking, as Pi does in its terminal. Use it only where that is acceptable.
- **For untrusted repositories, isolate.** Open them in a container, a virtual machine or a dev container, not on a
  machine with your keys and credentials. VS Code's Restricted Mode limits Pi Atelier to Ask and Plan, but it is not
  isolation.
- **To approve every shell command**, turn off `piAtelier.approval.autoAllowReadOnlyShell` (Plan mode still runs
  read-only commands).
- **Add only MCP servers you trust**: a server runs code on your machine, and its read-only hints are believed in Ask
  and Auto-edit (A-13).

## 9. Reporting a vulnerability

Please do not open a public issue for a security problem. See [SECURITY.md](../SECURITY.md) for how to report one.

## 10. Second audit after publication (2026-12-08)

On the day the repository became public and 0.1.0 was released, the maintainer asked for a second review of the
whole public repository from every angle: the approval gate, the other attack surfaces, information exposure in
files, history, images and release assets, CI and the supply chain, the correctness of the runtime and the services,
the webviews (accessibility and localization included), documentation and licensing, and the build and test
suites. As before, it was carried out by AI agents (one reviewer per area), **not an independent third party**; the
High findings were reproduced again by the coordinating agent. The fixes were written by AI agents and released in
**0.1.1**. Because 0.1.0 had been released, the security fixes are published as
[GitHub security advisories](https://github.com/akahire6/pi-atelier/security/advisories).

**What was found**

- **No exposure**: no personal data, local environment details or secrets in any tracked file, commit, image,
  CI log or release asset, and no commit from before the history rewrite is reachable on GitHub.
- **High (2)**
  - *Secret files through search globs.* The grep tool and `rg --glob` judged a glob that contains `/` against the
    search folder, while ripgrep matches it against its working folder, so a secret file could be read without an
    approval card in every mode, Plan included. Globs are now judged as ripgrep applies them, and ask when that
    cannot be decided.
  - *MCP servers started through a package runner.* Pi starts user-level stdio MCP servers in the chat's folder. The
    Brave Search preset started `npx` without a working folder, so a repository could supply its own copy of the
    package, or its own registry, and have it run when a chat opened, even in Restricted Mode. The preset is now
    pinned and runs from the home folder; package-runner servers get `"cwd": "~"` when they are added or imported,
    and the MCP tab offers the same fix for existing ones.
- **Medium, approval gate**: link resolution that failed open on unusual paths; calls judged on the disk as it was
  before an earlier call in the same message changed it; `git diff` with folder operands outside a work tree;
  prefix rules that covered options which run programs or write files; Unicode case folding of protected names on
  APFS and NTFS; GNU grep's include and exclude order; an approval card that could hide the end of a command; and
  single-key decisions from outside the card. All fixed.
- **Medium, other**: a configuration file that is a link to a device could exhaust the extension host's memory; on
  Windows, the check that keeps workspace-specific MCP servers out of the user-level configuration missed paths with
  backslashes; a rewind could drop edits made between an approval and the call, or while its conflict question was
  open; edits made to a proposal in the diff editor could be lost. All fixed.
- **Low and Info**: relative `PATH` entries, a symbolic link in `.pi`, the ownership of the private secrets folder,
  links to local addresses, incognito rules, checkpoint reads, and many correctness, accessibility, localization,
  documentation, licensing and CI items. Fixed, except for the items below.
- **Repository**: `main` and release tags are protected by rulesets, releases are immutable and carry build
  provenance, Dependabot security updates and CodeQL are on, and workflows may use only GitHub-owned actions pinned
  to a commit SHA.

**Still open after 0.1.1**

- **UP-1**: Pi 1.8.0 pins fixed versions of the affected packages. The minimum stays Pi 1.0.2, so that the
  compatibility tests keep covering it; Pi Atelier recommends 1.8.0 or newer and says so when it finds an older Pi.
- Pi cannot load extensions from a path that contains Unicode spaces (for example a Windows user name with a
  full-width space). On Windows the short (8.3) form of the path is used when it exists; otherwise the chat explains
  why Pi cannot start.
- A file that changes while its edit waits for approval is not watched (design §6.3); the edit is checked against
  the file when it runs and asked again if the file changed.
- Some development-only dependencies, including those pinned by the minimum Pi used in tests, have published
  advisories; none of them is shipped in the VSIX, which CI checks.
