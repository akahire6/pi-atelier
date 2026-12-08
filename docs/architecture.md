# Architecture overview

A short map for contributors. The design documents have the details and the reasons:

| Document                                         | Covers                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| [design/core.md](design/core.md)                 | The extension host: running Pi, the bridge protocol, approvals, diffs, checkpoints, sessions     |
| [design/webview.md](design/webview.md)           | The chat and settings webviews, the view model, keyboard and accessibility, the manifest         |
| [design/services.md](design/services.md)         | Local models, MCP, the web and guard Pi extensions, build, tests and publishing                  |
| [TESTING.md](TESTING.md)                         | How each test layer runs, and the manual smoke checklist                                         |
| [RELEASING.md](RELEASING.md)                     | Releases on GitHub; the Marketplace and Open VSX are optional and off for now                    |
| [TEAM.md](TEAM.md)                               | Ownership and rules when several people (or agents) work in the same checkout                    |

## The three parts

```
VS Code extension host  (src/host, dist/extension.js)            Pi child process (the user's own `pi`)
┌────────────────────────────────────────────────────┐          ┌──────────────────────────────────────┐
│ supervisor → RPC client ─── stdin/stdout JSON lines ┼──────────┤ pi --mode rpc                         │
│ host bridge ◄──────────── in-band bridge protocol ──┼──────────┤   -e bridge.mjs  approvals, plan, tree│
│ approval engine · diff service · checkpoints        │          │   -e web.mjs     web_search, web_fetch│
│ session controller → ChatSnapshot + UiDelta         │          │   -e guard.mjs   tool output cap      │
│ services: models, MCP, web keys, settings           │          └──────────────────────────────────────┘
└───────────────┬─────────────────────────────────────┘
                │ postMessage: one snapshot, then batched deltas; intents back
Webviews (src/webview, dist/webview): chat (side bar and editor tabs) and settings, React
```

- **Pi is not bundled.** Pi Atelier starts the `pi` the user installed (minimum 1.0.2), one process per live chat,
  so `~/.pi/agent` (models, settings, sessions, MCP servers, auth) is shared with the Pi CLI unchanged. The user's
  own Pi extensions, skills and prompt templates stay active.
- **The bridge** (`src/pi-extensions/bridge`) runs inside Pi and talks to the host over the same RPC stream. It gates
  tool calls for approval, computes edit previews with Pi's own edit tool, and performs tree navigation and plan
  mode. `web` and `guard` are the other two bundled Pi extensions. Each is one self-contained ESM file loaded with
  `pi -e`.
- **The host owns the truth.** It turns Pi's events into a `ChatSnapshot` and `UiDelta`s (`src/shared/protocol`).
  The webview renders the snapshot, applies deltas with the same shared pure function, and sends intents back. It
  never sees raw Pi events.

## Source layout

| Path                     | What                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `src/shared/`            | Contracts: types and pure functions used by every part (protocol, approval, budgets, models, MCP, web) |
| `src/host/`              | Extension host: `pi/` process, `bridge/`, `diff/`, `checkpoint/`, `session/` (with the approval engine), `views/`, `ide/`, `services/`, `webview/` |
| `src/pi-extensions/`     | `bridge`, `web`, `guard`: code that runs inside the Pi process                                 |
| `src/webview/`           | React UI: `platform/`, `ui/` kit, `chat/`, `transcript/`, `tools/`, `composer/`, `approval/`, `settings/`, `harness/` |
| `contrib/`               | Manifest fragments merged into `package.json` by `scripts/gen-manifest.mjs`                    |
| `l10n/`                  | Runtime strings (English and Japanese) for the host and the webviews                           |
| `test/`                  | Mock model server, fake Pi, end-to-end and VS Code integration tests                          |
| `media/`                 | Icon, walkthrough pages, README screenshots (only the icon and walkthrough ship)               |

Layering is enforced by `scripts/check-boundaries.mjs`: `shared` imports only itself and three pure packages (`diff`,
`partial-json`, `jsonc-parser`), never `vscode` or Node built-ins; `host`, `pi-extensions` and `webview` import
`shared` but not each other, and nothing outside `src/` except `package.json` (tests may also use `test/`). Files that
import `vscode` stay thin so the logic runs under Vitest.

## Build and generated files

| Command                     | Produces                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run build`             | `dist/extension.js`, `dist/pi-extensions/*.mjs` (esbuild), `dist/webview/` (Vite)         |
| `npm run gen:manifest`      | `contributes` in `package.json` and `package.nls*.json`, from `contrib/`                  |
| `npm run l10n:export`       | `l10n/bundle.l10n.json` from every `l10n.t("…")`; Japanese is in `l10n/bundle.l10n.ja.json` |
| `npm run notices`           | `THIRD_PARTY_NOTICES.md` from the packages the bundlers actually include                  |
| `npm run readme:tables`     | The settings and keyboard shortcut tables in both READMEs, from the manifest              |
| `node scripts/screenshots.mjs` | `media/icon.png` and the README screenshots, from the webview state galleries          |

CI checks that the manifest, the l10n bundles, `THIRD_PARTY_NOTICES.md` and the README tables are up to date. The
screenshots and the icon are regenerated by hand (`docs/RELEASING.md`).

## Principles that shape the code

- **Transparency**: nothing reaches the model that the user cannot see in the chat. Collapsing is fine; hiding is not.
- **Diff, consent, log**: files under `~/.pi/agent` and `.pi/` are shared with the Pi CLI and are changed only through
  a proposal the user reviews as a diff and confirms; every change is logged.
- **Built for local models**: token costs are always visible, outputs are sized to the context window, and the UI
  says what phase a slow run is in.
- **Localized**: every user-facing string goes through `l10n.t` (English and Japanese); text the model reads stays
  English.
