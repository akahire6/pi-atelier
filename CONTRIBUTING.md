# Contributing to Pi Atelier

Thank you for helping. Pi Atelier is an independent VS Code extension for the [Pi coding agent](https://pi.dev); it
is not part of Pi. A problem that also happens with Pi in a terminal belongs to
[Pi's issue tracker](https://github.com/earendil-works/pi/issues).

## Reporting problems

- **Bugs and ideas**: open an [issue](../../issues). Include the versions (Pi Atelier, `pi --version`, VS Code, the
  operating system), the model server, and the log from **Pi Atelier: Show Logs**, with keys and private paths removed.
- **Security problems**: never in a public issue. Use **Report a vulnerability** on the repository's Security tab
  (a private advisory). [SECURITY.md](SECURITY.md) says what is in scope and what to include.

## Setting up

- Node.js 22.19 or newer. `.nvmrc` names the major version, and npm stops on an older Node (`devEngines` in
  `package.json`).
- VS Code 1.100 or newer.
- No model and no API key: the tests use a scripted mock model.

```sh
npm ci                 # also installs the pinned Pi (the lowest supported version) that the tests run
npm run build          # dist/
```

Press F5 in VS Code (**Run Pi Atelier**) to start an Extension Development Host.
[docs/architecture.md](docs/architecture.md) explains how the code is laid out, [docs/TESTING.md](docs/TESTING.md) the
test suites.

## Before a pull request

```sh
npm run verify         # type check, lint and layering, unit tests, build
npm run test:e2e       # the real Pi (pinned) against a scripted mock model
```

When you change one of these, also run:

| You changed                            | Run                                                              |
| -------------------------------------- | ---------------------------------------------------------------- |
| The webviews (UI)                      | `npm run test:webview` (once: `npx playwright install chromium`) |
| Code that uses the VS Code API         | `npm run test:integration` (downloads VS Code)                   |
| Commands, settings, views (`contrib/`) | `npm run gen:manifest`, then `npm run readme:tables`             |
| User-facing text                       | `npm run l10n:export`, Japanese in `l10n/bundle.l10n.ja.json`    |
| A bundled dependency                   | `npm run notices` and `npm run notices:audit`                    |

CI runs all of these on every pull request: the unit tests on Linux, macOS and Windows, the end-to-end tests on Linux
and macOS, and the VS Code integration and webview tests on Linux.

## Conventions

- **TypeScript** strict, with `noUncheckedIndexedAccess`. Biome formats and lints (`npm run format`): two spaces,
  double quotes, 120 columns.
- **Layering** (`scripts/check-boundaries.mjs`): `src/shared` holds contracts and pure code; the extension host
  (`src/host`), the extensions loaded into Pi (`src/pi-extensions`) and the webviews (`src/webview`) use `shared` but
  not each other. Files that import `vscode` stay thin, so the logic runs under Vitest.
- **Manifest**: never edit `contributes` in `package.json` by hand. Edit `contrib/<area>.json` and its strings in
  `contrib/<area>.nls.json` and `contrib/<area>.nls.ja.json`, then run `npm run gen:manifest`.
- **Localization**: every string a user sees is in English and Japanese: `vscode.l10n.t("…")` in the host,
  `l10n.t("…")` in the webviews (with the import shape that [docs/TEAM.md](docs/TEAM.md) describes). Text that the
  model reads (tool descriptions and results) stays English.
- **Nothing hidden**: what Pi Atelier adds to the model's input is visible in the chat, and nothing is written under
  `~/.pi/agent` without a diff the user accepts.
- **Tests** live next to the code as `*.test.ts(x)`. They never touch the real `~/.pi/agent` and never call a real
  model.
- **Dependencies**: all of them are devDependencies, because the extension ships bundles (`dist/`), not
  `node_modules`. Open an issue before adding one. A package that ends up in `dist/` needs a license on the allow-list
  in `scripts/gen-third-party.mjs`.
- **Commits**: one logical change per commit, a subject in the imperative of at most 72 characters, and a body that
  says why. Code comments and documentation are in plain English (the Japanese README and translations excepted).

## AI-assisted development

Most of Pi Atelier was written by AI coding agents (Claude, in Claude Code); see "How this was built" in the
[README](README.md). Every commit an agent wrote says so in a `Co-Authored-By` line. [docs/TEAM.md](docs/TEAM.md) is
that agent team's working agreement: its hard rules (agents do not commit, only an integrator edits shared files,
contracts are frozen after "Wave 0") belong to that process, not to you. The design documents in
[docs/design/](docs/design/) are what the agents were asked to build.

Contributions made with AI assistance are welcome on the same terms as any other: you are responsible for every line.
Read it, run the checks above, and be ready to explain it. Say in the pull request that a tool helped, and keep the
`Co-Authored-By` line if your tool adds one. Do not paste secrets, private code or private paths into a tool, a
commit or a pull request.

## License

By contributing, you agree that your contribution is licensed under the project's [MIT License](LICENSE).
