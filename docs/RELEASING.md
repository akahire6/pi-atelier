# Releasing Pi Atelier

A release is one VSIX, built once by `.github/workflows/release.yml` when a tag `v<version>` is pushed, attested with
signed build provenance, and attached to a GitHub Release together with its SHA-256 checksum. The workflow can also
publish the same VSIX unchanged to the Visual Studio Marketplace and Open VSX.

> **For now, Pi Atelier is released on GitHub only** (maintainer's decision, 2026-12-08). The two publish jobs run
> only when the repository variables `PUBLISH_MARKETPLACE` and `PUBLISH_OPEN_VSX` are `true` (Settings › Secrets and
> variables › Actions › Variables); neither is set, so a tag makes the GitHub Release alone. Sections 1 and 2 (the
> publisher ID, Trusted Publishing, the Open VSX token) are needed only before turning a registry on.

```
tag v0.1.0 ─► verify: tag on main, version x.y.z, generated files, notices:audit, verify, e2e
  └─► package (fresh runner, build only): package once → check:vsix → sha256
        └─► attest: build provenance for the VSIX (Sigstore)
              ├─► publish-marketplace  vsce publish --oidc --packagePath <vsix>   (environment: marketplace)
              ├─► publish-open-vsx     ovsx publish <vsix>, token from $OVSX_PAT  (environment: open-vsx)
              └─► github-release       VSIX + .sha256 + the CHANGELOG section, created in one step
```

`github-release` waits for both publish jobs and runs when each of them succeeded or was skipped (turned off); a
publish job that failed or was cancelled holds the release back.

## 1. Names: publisher, repository, copyright

No placeholder is left. The publisher (`akahire6`, so the extension ID is `akahire6.pi-atelier`), the GitHub
repository (`akahire6/pi-atelier`) and the copyright holder (`akahire6`) are set. Before turning on a registry
(section 2), create the publisher `akahire6` on the Marketplace and the namespace `akahire6` on Open VSX, or change
`package.json` → `publisher` to the ID you registered: the extension ID follows the publisher, so change it before the
first release that reaches a registry.

The publisher is named nowhere else. Besides `package.json` (`repository`, `homepage`), the repository is named only
in the reporting links of `SECURITY.md` and `.github/ISSUE_TEMPLATE/config.yml`, and in the READMEs' CI badge,
maintainer link and `gh attestation verify` command:

- `vsce` derives the Marketplace's Repository and Issues (`bugs`) links from `repository`, so `package.json` has no
  `bugs` field; `homepage` is the repository's README.
- `vsce` rewrites the relative links and images of `README.md` and `CHANGELOG.md` when it packages: links become
  `https://github.com/<owner>/<repo>/blob/<tag>/<path>` and images `https://github.com/<owner>/<repo>/raw/<tag>/<path>`
  in a release (`HEAD` in a local package; see "How the README is published" below). The READMEs link to releases
  and issues as `../../releases` and `../../issues`, which resolve correctly both on GitHub and on the Marketplace.
- The workflows use `${{ github.repository }}` and never name the owner.

The release workflow refuses to run while `repository.url` contains `/OWNER/`. After editing `package.json`, run
`node scripts/gen-manifest.mjs --check` (it must still pass) and package once locally (section 5). Tests that need the
extension ID derive it from `package.json`.

## 2. One-time setup

### Visual Studio Marketplace: Trusted Publishing (OIDC)

The workflow stores no Marketplace token. `vsce publish --oidc` (from `@vscode/vsce` 4.1.1, our devDependency)
requests a GitHub Actions OIDC token for the audience `marketplace.visualstudio.com`, exchanges it at the
Marketplace for a publishing token that is valid for up to 15 minutes, and does **not** fall back to a personal
access token. `--oidc` works together with `--packagePath`, so the VSIX built in the `build` job is the one that is
published.

1. Create the publisher at <https://marketplace.visualstudio.com/manage> with the ID you put in `publisher`.
2. In the publisher's settings, add a **Trusted Publishing** policy for GitHub Actions that names:
   - the repository owner and name,
   - the workflow file `.github/workflows/release.yml`,
   - the environment `marketplace`.
   Follow the Marketplace's own instructions for the exact form; the names must match exactly.
3. In the GitHub repository, create the environment **`marketplace`** (Settings › Environments). Recommended:
   deployment branches and tags limited to `v*` tags, and required reviewers.

The `publish-marketplace` job has `permissions: id-token: write` and runs in that environment. If the very first
publish of a new extension is refused through OIDC, upload the VSIX from the GitHub Release once by hand on the
publisher's management page; later releases go through the workflow.

### Open VSX

1. Create an Eclipse Foundation account at <https://accounts.eclipse.org>, sign in to <https://open-vsx.org> with
   GitHub, link the Eclipse account in your Open VSX profile, and accept the **Eclipse Foundation Open VSX Publisher
   Agreement** there.
2. Create an access token on open-vsx.org (your avatar › Settings › Access Tokens).
3. Create the namespace, with the same name as `publisher`:

   ```sh
   npx ovsx create-namespace <publisher> -p <token>
   ```

   To get the "verified" mark, ask for ownership of the namespace as described in the Open VSX publishing guide.
4. In the GitHub repository, create the environment **`open-vsx`** with the secret **`OVSX_PAT`** set to the token.

`ovsx` 1.4 can also publish with trusted publishing (`--trusted-publishing`); the workflow uses the token for now.
Tokens expire: renew `OVSX_PAT` before a release if needed.

### GitHub

These are repository settings; the workflow cannot check them, so check them before a release.

- The `github-release` job needs `contents: write`, and `attest` needs `id-token: write` and `attestations: write`
  (both declared in the workflow). If your organization limits the `GITHUB_TOKEN`, allow them for this repository
  (Settings › Actions › General › Workflow permissions).
- **Immutable releases** (Settings › General › Releases): once published, a release's assets and tag cannot change,
  and GitHub adds a release attestation. The workflow creates each release in one step (`gh release create` with the
  VSIX, the checksum and the notes) and never edits it afterwards.
- **Rulesets** (Settings › Rules › Rulesets), so that no tag moves under a published release and `main` stays
  intact: `main` cannot be deleted or force-pushed; `v*` tags cannot be updated or deleted (no bypass); only
  maintainers can create `v*` tags; and the CI checks are required on `main`. The release workflow itself refuses a
  tag whose commit is not on `main`.
- **Environments before variables.** Create the `marketplace` and `open-vsx` environments (section 2, with
  deployment tags limited to `v*` and required reviewers) *before* setting `PUBLISH_MARKETPLACE` or `PUBLISH_OPEN_VSX`
  to `true`: a job that names an environment that does not exist creates it, without any protection.

## 3. Versions and pre-releases

- `package.json` → `version` is the source of truth. The tag must be `v` + that version; the workflow checks it.
- **Odd minor versions are pre-releases** (0.1.x, 0.3.x, 1.1.x), even minor versions are stable (0.2.x, 1.0.x,
  1.2.x). For an odd minor, the workflow packages with `vsce package --pre-release`, publishes with `--pre-release`
  to the Marketplace (vsce refuses that flag for a VSIX that was not packaged as a pre-release), lets `ovsx` read the
  flag from the VSIX (it ignores packaging flags for a packaged extension), and marks the GitHub Release as a
  pre-release.
- The Marketplace does not accept SemVer suffixes such as `-beta.1`; use plain `major.minor.patch`.
- VS Code installs the highest version a user is eligible for, so a stable release must have a higher version than
  every earlier pre-release (for example 0.2.0 after 0.1.x).
- `preview: true` stays in `package.json` until 1.0.

## 4. Release checklist

1. `main` is green in CI (including the integration tests on VS Code 1.100.0 and stable and the webview tests) and
   in the nightly Pi compatibility run. The release workflow runs the type check, lint, unit and end-to-end tests
   again, but not the integration or webview tests: those must be green on `main`.
2. Run the manual smoke checklist in [TESTING.md](TESTING.md) on VS Code 1.100 and stable, in English and Japanese.
3. Set the version: `npm version <x.y.z> --no-git-tag-version` (updates `package.json` and `package-lock.json`).
4. In `CHANGELOG.md`, move the entries from `[Unreleased]` into `## [x.y.z] - YYYY-MM-DD` with today's date. The
   workflow requires the dated heading and uses that section as the release notes.
5. Regenerate and check:

   ```sh
   node scripts/gen-manifest.mjs --check
   npm run l10n:check
   npm run notices            # THIRD_PARTY_NOTICES.md
   npm run readme:tables      # settings and shortcut tables in both READMEs
   node scripts/screenshots.mjs   # only if the UI changed visibly
   ```

6. Package locally (section 5) and install the VSIX into a clean profile:
   `code --profile pia-release --install-extension pi-atelier-<x.y.z>.vsix`.
7. Commit and push to `main`. The screenshots must be on the default branch before the release (see below).
8. Tag and push: `git tag v<x.y.z> && git push origin v<x.y.z>`.
9. Watch the **Release** workflow and approve the environment deployments if reviewers are required.
10. Check the result: the GitHub Release with the VSIX and `.vsix.sha256`, marked immutable, and that the VSIX
    downloaded from it passes the same checks users run (README, "Install"):

    ```sh
    gh release download v<x.y.z> -R akahire6/pi-atelier
    sha256sum --check pi-atelier-<x.y.z>.vsix.sha256
    gh attestation verify pi-atelier-<x.y.z>.vsix -R akahire6/pi-atelier
    gh release verify-asset v<x.y.z> pi-atelier-<x.y.z>.vsix -R akahire6/pi-atelier   # the immutable release
    npm run check:vsix -- pi-atelier-<x.y.z>.vsix
    ```

    With the registries turned on, also the version on both registries, and that the Open VSX copy has the same
    checksum:

    ```sh
    npx ovsx get <publisher>.pi-atelier --versionRange <x.y.z> -o openvsx.vsix
    sha256sum openvsx.vsix    # compare with the .sha256 asset of the GitHub Release
    ```

### If a job fails

- **Re-run the failed jobs** ("Re-run failed jobs", not "Re-run all jobs"). The re-run reuses this run's VSIX and
  its checksum. Both publish steps use `--skip-duplicate`, so a registry that already has the version
  is skipped, and the GitHub Release step finds an existing release and succeeds when it holds this very VSIX (same
  SHA-256 digest).
- "Re-run all jobs" packages again, and a new VSIX differs from the first one (the zip records the build time). The
  GitHub Release step then fails instead of replacing the published VSIX: a release is never changed. Fix forward
  with a new patch version.
- If a run stopped while it was creating the release, GitHub may hold a draft release for the tag. Delete the draft
  (Releases › the draft › Delete) and re-run the failed jobs.
- `GitHub Actions did not provide an OIDC token request URL and token`: the job lacks `id-token: write`.
- `Marketplace OIDC token exchange` errors: the Trusted Publishing policy does not match the owner, repository,
  workflow file or environment.
- A version cannot be published twice to the Marketplace. Fix forward with a new patch version.

## 5. Packaging locally

```sh
npm run package       # production build, then vsce package --no-dependencies → pi-atelier-<version>.vsix
npm run check:vsix    # allow-list, required files, no source maps or test hooks, size budget (3 MiB)
npm run check:vsix -- path/to/other.vsix   # any other VSIX, for example one downloaded from a release
```

Add `-- --pre-release` to `npm run package` to build the pre-release flavor. `check:vsix` reads the VSIX itself (no
`unzip` needed) and fails when:

- an entry is not on its allow-list (the manifest, the README files, the changelog, the license, the notices,
  `dist/` bundles, webview chunks and assets, the l10n bundles, the icon and the walkthrough pages), so sources,
  tests, docs, scripts, `node_modules`, build metadata and the README screenshots cannot slip in;
- a required file is missing: the Pi extensions (`bridge.mjs`, `guard.mjs`, `web.mjs`, `web-extract.mjs`), both webview
  entries (`chat.js`, `settings.js`), both l10n bundles, the package nls files, and every file the manifest names
  (icon, walkthrough pages in both languages);
- anything is a source map or refers to one (`sourceMappingURL`);
- the build has test hooks (the integration-test API in `extension.js`, the test endpoint override in `web.mjs`),
  which only a development build has (security audit 2026-12-03, C-7);
- the VSIX is larger than 3 MiB.

## 6. How the README is published

- The Marketplace and Open VSX show `README.md` (packaged as `extension/readme.md`) and `CHANGELOG.md`. `README.ja.md`
  ships in the VSIX and is linked from the top of `README.md`.
- When packaging, `vsce` rewrites relative links and images in `README.md` and `CHANGELOG.md` using
  `repository.url` (GitHub: `…/blob/<branch>/…` for links, `…/raw/<branch>/…` for images). The release workflow
  passes `--githubBranch <tag>`, so an installed version shows the README, screenshots and links of its own tag;
  the screenshots in `media/screenshots/` must be committed before you tag. A local `npm run package` uses `HEAD`, the
  default branch.
- `vsce` rejects images that are not HTTPS after this rewriting, and SVG images other than badges from trusted
  hosts. Keep README images as PNG in `media/`, referenced with relative paths.
- In README and CHANGELOG text, `#` followed by a number after a space becomes a link to that issue of the repository.
- The README art in `media/readme/` (the hero composite, the highlight cards and the architecture diagram, in English
  and Japanese) comes from the HTML pages in `media/src/readme/`, rendered by `node scripts/screenshots.mjs art` from
  the screenshots; run it after the screenshots change. Like the screenshots, it is not part of the VSIX.
- The screenshots and the icon come from `node scripts/screenshots.mjs`, which renders the webview state galleries
  (`src/webview/harness/gallery.html`, `src/webview/settings/harness/gallery.html`) and `media/src/icon.svg` with
  Playwright's Chromium (install it with `npx playwright install chromium`, or set `PIA_CHROMIUM` to a Chromium
  binary). They are not part of the VSIX (`.vscodeignore`).

## 7. Third-party notices

`THIRD_PARTY_NOTICES.md` lists every npm package whose code ends up in `dist/`, with its license text. It is built
by `scripts/gen-third-party.mjs` from in-memory builds of the extension host and Pi extensions (esbuild metafiles)
and of the webviews (the Vite/Rolldown module graph), so it follows what is really bundled. `npm run notices`
rewrites it; `npm run notices:check` (CI) fails when it is stale or when a bundled package has a license outside
the allow-list in the script. Extend the allow-list only after checking the license. The esbuild options in that
script mirror `esbuild.mjs`; when entry points, externals or aliases change there, change them in both places.

Shiki's grammars and themes keep the licenses of the projects they come from (MIT, Apache-2.0, BSD-3-Clause, MPL-2.0
for hcl and terraform, …). The notices list each one that is bundled, with its upstream source and license and one
copy of each license text, taken from the `tm-grammars` and `tm-themes` devDependencies, the collections Shiki's
packages are generated from. The script fails when a bundled grammar or theme differs from the one in those
packages: when Shiki is updated, update `tm-grammars` and `tm-themes` to the versions that Shiki release was built
from (Dependabot updates them in the same group). The notices also credit the code adapted from Pi's plan-mode
example.

`npm run notices:audit` (CI and the release workflow) fails when `npm audit` reports an advisory for a package that is
bundled. Every dependency is a devDependency, so `npm audit --omit=dev` would check nothing; advisories for test and
build tools (the pinned Pi, `@vscode/test-cli`, …) do not ship and do not fail this check.
