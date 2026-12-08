# Working agreement of the AI agent team

> This file describes the process of the AI coding agents that built Pi Atelier: several agents working in parallel
> in one checkout, each on assigned paths, with an integrator who owned the shared files (see "How this was built" in
> the [README](../README.md)). It is kept as the record of how that work was organised, and it still applies to an
> agent working on the code that way. Its hard rules (no commits, no `package.json` edits, contracts frozen after
> "Wave 0") belong to that process. Human contributors follow [CONTRIBUTING.md](../CONTRIBUTING.md) instead; the
> layering and conventions below apply to everyone.

Pi Atelier is built by several agents working in the same checkout at the same time.
These rules keep that safe. Read this file and the design doc for your area before writing code.

## Where things are

| Path                                    | What                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| `docs/design/core.md`                   | Extension-host core: Pi process, bridge protocol, approvals, diff, checkpoints, sessions |
| `docs/design/webview.md`                | Webview UI/UX, view model, contributes                                                   |
| `docs/design/services.md`               | Local model management, MCP management, web tools, release engineering                   |
| `src/shared/`                           | **Contracts**: types and pure functions shared by all areas. Frozen after Wave 0         |
| `src/host/`                             | VS Code extension host (CommonJS bundle, `vscode` API)                                   |
| `src/pi-extensions/{bridge,guard,web}/` | Extensions that run _inside the Pi process_ (loaded with `pi -e`)                        |
| `src/webview/`                          | React UI that runs in the webview sandbox                                                |
| `test/mocks/`                           | Scripted OpenAI-compatible server, fake Pi process, harness for spawning a real Pi       |
| `contrib/`                              | Manifest fragments merged into `package.json` by `scripts/gen-manifest.mjs`              |

Pi itself is a pinned devDependency (the lowest version we support):

- binary: `node_modules/.bin/pi` (1.0.2)
- docs: `node_modules/@earendil-works/pi-coding-agent/docs/*.md` — `rpc.md`, `rpc-commands.md`, `json.md`,
  `rpc-extension-ui.md`, `extensions.md`, `session-format.md`, `mcp.md`, `models.md`, `settings.md`
- types: `node_modules/@earendil-works/pi-coding-agent/dist/**/*.d.ts`
- examples: `node_modules/@earendil-works/pi-coding-agent/examples/`

Treat those as the source of truth for Pi's behavior. When a design doc and Pi disagree, Pi wins: say so in your report.

## Hard rules

1. **Edit only the paths you were assigned.** If you need a change elsewhere, describe it in your final report.
2. **Never edit** `package.json`, `package-lock.json`, `package.nls*.json`, `tsconfig*.json`, `biome.json`,
   `esbuild.mjs`, `vite.config.mts`, `vitest*.config.mts`, `scripts/**`, `test/mocks/vscode.ts`, `docs/TEAM.md`.
   Only the integrator changes these. Do not run `npm install`; list any dependency you need in your report.
3. **No git commands that change state** (`commit`, `add`, `stash`, `checkout`, `reset`, `restore`, `clean`). Read-only git is fine.
4. **Contracts in `src/shared/` are frozen after Wave 0.** If a contract is wrong or missing something, do not
   change it: work around it locally, and put the exact change you need in your report.
5. **Never touch the real `~/.pi/agent`.** Tests that start Pi must set `PI_CODING_AGENT_DIR` to a fresh temp
   directory (use the harness in `test/mocks/`). Never send prompts to a real model from tests.
6. **Do not kill processes you did not start.** Use port 0 for any server you open, and `fs.mkdtemp` for temp dirs.
7. Manifest contributions (commands, views, menus, keybindings, configuration) go in `contrib/<area>.json`
   with their strings in `contrib/<area>.nls.json` **and** `contrib/<area>.nls.ja.json`.

## Layering (enforced by `node scripts/check-boundaries.mjs`)

- `shared` imports nothing outside `src/shared` except three pure packages (`diff`, `partial-json`, `jsonc-parser`):
  no `vscode`, no `node:` modules.
- `host` may import `shared`. Never `webview` or `pi-extensions`.
- `pi-extensions` may import `shared`. Never `vscode`, `host` or `webview`.
- `webview` may import `shared`. Never `vscode`, `node:` modules, `host` or `pi-extensions`.

Import shared code as `@shared/...` (alias for `src/shared/...`). Relative imports have no file extension.

## Conventions

- TypeScript strict, `noUncheckedIndexedAccess`. No `any` unless a comment says why. Prefer plain data and pure functions.
- Formatting and lint: Biome (2 spaces, double quotes, 120 columns). Run it on your own paths only.
- Identifiers, comments and docs in English. Names come from `src/shared/identity.ts`
  (`piAtelier.*` for commands/settings/context keys, `pia` for the bridge).
- **User-facing strings are localized** (English + Japanese). Host: `vscode.l10n.t("…")`. Webview: exactly
  `import * as l10n from "@vscode/l10n";` then `l10n.t("literal text", …args)`. The extractor follows that import shape
  only: a bare `t()`, a named `{ t }` import or any wrapper is silently **not** extracted. Never hard-code UI text.
  Text that the _model_ reads (tool descriptions, tool results, block reasons) is English only and is not localized.
- **Line separators**: never type the escape sequences for U+2028 / U+2029 in source. Tooling can turn them into the raw
  characters and break the file. Build them with `String.fromCharCode(0x2028)` / `String.fromCharCode(0x2029)`.
- **Transparency**: never add hidden content to what the model sees. Anything we inject must be visible in the chat.
- **Never write under `~/.pi/agent/`** without showing the user a diff and getting explicit consent.
- Keep `vscode` out of logic: put logic in modules that take their dependencies as arguments, and keep files that
  import `vscode` thin. Unit tests run under Vitest with a minimal `vscode` stub.
- Tests live next to the code as `*.test.ts(x)`. Webview tests that need a DOM start with `// @vitest-environment happy-dom`.

## Commands

```bash
npm run typecheck:shared | typecheck:host | typecheck:pi | typecheck:webview | typecheck:test
npx vitest run <path>                 # unit tests under a path
npx biome check --write <your paths>  # format + lint your own files
node scripts/check-boundaries.mjs     # layering
node esbuild.mjs                      # host + pi-extensions bundles -> dist/
npx vite build                        # webview bundle -> dist/webview/
npm run test:e2e                      # real Pi + mock LLM (slow)
```

## Definition of done

- Type check for your area passes, your tests pass, Biome is clean on your paths, boundaries pass.
- Your final report lists: files created or changed, what you verified and how (commands and results),
  anything you could not finish, contract changes you need, and dependencies you need.
- Report failures plainly. A known gap that is written down is far better than one that is hidden.
