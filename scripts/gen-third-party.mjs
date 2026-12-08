// Generates THIRD_PARTY_NOTICES.md: the license of every npm package whose code is bundled into dist/, of every
// syntax grammar and color theme bundled with Shiki, and of the code adapted from Pi.
//
//   node scripts/gen-third-party.mjs           write THIRD_PARTY_NOTICES.md   (npm run notices)
//   node scripts/gen-third-party.mjs --check   fail when it is stale           (npm run notices:check)
//   node scripts/gen-third-party.mjs --audit   fail when a bundled package has a known npm advisory (npm run
//                                              notices:audit; asks the registry through `npm audit`)
//
// All fail when a bundled package, grammar or theme has a license outside the allow-lists or no license information.
//
// What is bundled is taken from the bundlers themselves, not from package.json: the script runs the same builds as
// `npm run build` in memory (nothing is written to dist/) and collects the modules they include:
//   - esbuild metafiles for the extension host and the Pi extensions (the config mirrors esbuild.mjs; keep the two in
//     step: entry points, externals, alias and mainFields decide which packages are bundled)
//   - the Vite/Rolldown build of the webviews (vite.config.mts, used as is), via each output chunk's module list
//     and the CSS it imports (fonts and other assets come from the same packages)
// Production builds skip dist/meta, so reading metafiles from disk is not an option.
//
// Shiki's grammars and themes (@shikijs/langs, @shikijs/themes) are MIT as packages, but each grammar and theme keeps
// the license of the project it comes from. Their sources and licenses are read from tm-grammars and tm-themes
// (devDependencies), the collections Shiki's packages are generated from. The script checks that every bundled
// grammar and theme is identical to the one in those packages, so the metadata describes what really ships: when
// Shiki is updated, update tm-grammars and tm-themes to the versions that Shiki release was built from.
//
// Every devDependency is a development dependency to npm, so `npm audit --omit=dev` audits nothing. --audit instead
// matches npm audit's findings against the package folders that end up in dist/.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = path.join(root, "THIRD_PARTY_NOTICES.md");
const check = process.argv.includes("--check");
const audit = process.argv.includes("--audit");

/** SPDX identifiers that may ship. An expression passes when every AND term and at least one OR term is allowed. */
const ALLOWED_LICENSES = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "CC-BY-4.0", // @vscode/codicons (the icon font)
  "CC0-1.0",
  "Unlicense",
  "BlueOak-1.0.0",
  "Zlib",
]);

/**
 * Licenses allowed for Shiki grammars and themes on top of ALLOWED_LICENSES. MPL-2.0 is file-level copyleft: the
 * grammar files ship unmodified, and the notices say where their Source Code Form is (MPL-2.0 section 3.2).
 */
const ALLOWED_GRAMMAR_LICENSES = new Set(["MPL-2.0", "LicenseRef-TextMate-bundle"]);

/** The license under which TextMate's own bundles (github.com/textmate) are published, from their READMEs. */
const TEXTMATE_BUNDLE_LICENSE = `If not otherwise specified (see below), files in this repository fall under the following license:

	Permission to copy, use, modify, sell and distribute this
	software is granted. This software is provided "as is" without
	express or implied warranty, and with no claim as to its
	suitability for any purpose.

An exception is made for files in readable text which contain their own license information, or files where an accompanying file exists (in the same directory) with a “-license” suffix added to the base-name name of the original file, and an extension of txt, html, or similar. For example “tidy” is accompanied by “tidy-license.txt”.`;

/**
 * Corrections to the tm-grammars metadata, each checked by hand against the upstream project. Keyed by grammar name.
 * `text` replaces the license text from tm-grammars' NOTICE file (for grammars that have none there).
 */
const GRAMMAR_LICENSE_OVERRIDES = {
  // tm-grammars says NOASSERTION; the upstream LICENSE it quotes is the Apache License 2.0 notice of Plataformatec.
  elixir: { license: "Apache-2.0" },
  // No license in the metadata or the NOTICE file; TextMate's bundles state their license in the README.
  toml: {
    license: "LicenseRef-TextMate-bundle",
    licenseUrl: "https://github.com/textmate/toml.tmbundle/blob/master/README.mdown",
    text: TEXTMATE_BUNDLE_LICENSE,
  },
  yaml: {
    license: "LicenseRef-TextMate-bundle",
    licenseUrl: "https://github.com/textmate/yaml.tmbundle/blob/master/README.mdown",
    text: TEXTMATE_BUNDLE_LICENSE,
  },
};

/** How the table names a LicenseRef. */
const LICENSE_LABELS = { "LicenseRef-TextMate-bundle": "TextMate bundle license (permissive)" };

/**
 * Code adapted from Pi rather than bundled from a package. The copyright line is the one in Pi's LICENSE at the
 * version the code was taken from (1.0.2); Pi's npm package does not include its LICENSE file.
 */
const ADAPTED_FROM_PI = {
  what:
    "The list of read-only shell commands used in Plan mode (`src/shared/approval.ts`, bundled into `dist/`) started " +
    "from `isSafeCommand` in Pi's plan-mode example extension (`examples/extensions/plan-mode/utils.ts` in " +
    "`@earendil-works/pi-coding-agent` 1.0.2) and was rewritten from there.",
  source: "https://github.com/earendil-works/pi",
  license: "MIT",
  text: `MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`,
};

/** Bundlers add small runtime helpers of their own to the output. Listed when the build used them. */
const RUNTIME_HELPERS = { host: ["esbuild"], "pi-extensions": ["esbuild"], webview: ["rolldown", "vite"] };

// ---- esbuild (extension host and Pi extensions; mirrors esbuild.mjs) ----------------------------------------------

function piEntryPoints() {
  const dir = path.join(root, "src/pi-extensions");
  const entries = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const extDir = path.join(dir, ent.name);
    if (fs.existsSync(path.join(extDir, "index.ts"))) entries.push(`src/pi-extensions/${ent.name}/index.ts`);
    for (const file of fs.readdirSync(extDir)) {
      if (/\.entry\.ts$/.test(file)) entries.push(`src/pi-extensions/${ent.name}/${file}`);
    }
  }
  return entries;
}

async function esbuildInputs() {
  const common = {
    bundle: true,
    absWorkingDir: root,
    write: false,
    metafile: true,
    minify: true,
    logLevel: "silent",
    alias: { "@shared": path.join(root, "src/shared") },
    platform: "node",
  };
  const host = await esbuild.build({
    ...common,
    entryPoints: ["src/host/extension.ts"],
    outfile: "dist/extension.js",
    format: "cjs",
    target: "node20",
    external: ["vscode"],
    mainFields: ["module", "main"],
  });
  const pi = await esbuild.build({
    ...common,
    entryPoints: piEntryPoints(),
    outdir: "dist/pi-extensions",
    outExtension: { ".js": ".mjs" },
    format: "esm",
    target: "node22",
    external: [
      "@earendil-works/*",
      "@mariozechner/*",
      "typebox",
      "typebox/*",
      "@sinclair/typebox",
      "@sinclair/typebox/*",
    ],
  });
  const files = (result) => Object.keys(result.metafile.inputs).map((p) => path.resolve(root, p.replace(/^\w+:/, "")));
  return { host: files(host), "pi-extensions": files(pi) };
}

// ---- Vite (webviews) ----------------------------------------------------------------------------------------------

async function viteInputs() {
  const { build } = await import("vite");
  const ids = new Set();
  const result = await build({
    configFile: path.join(root, "vite.config.mts"),
    root,
    logLevel: "silent",
    build: { write: false, emptyOutDir: false, manifest: false, reportCompressedSize: false },
    plugins: [
      {
        name: "pia-notices-collect",
        // CSS imports are compiled into assets and do not appear in a chunk's module list; record every module.
        moduleParsed(info) {
          ids.add(info.id);
        },
        transform(_code, id) {
          ids.add(id);
          return null;
        },
      },
    ],
  });
  for (const output of Array.isArray(result) ? result : [result]) {
    for (const item of output.output ?? []) if (item.type === "chunk") for (const id of item.moduleIds) ids.add(id);
  }
  return [...ids].map((id) => id.replace(/\?.*$/, "")).filter((id) => !id.startsWith("\0"));
}

// ---- packages -----------------------------------------------------------------------------------------------------

/** The package root of a file inside node_modules, or null for our own sources. */
function packageRootOf(file) {
  const norm = file.replaceAll("\\", "/");
  const at = norm.lastIndexOf("/node_modules/");
  if (at < 0) return null;
  const rest = norm.slice(at + "/node_modules/".length).split("/");
  const name = rest[0]?.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  return name ? `${norm.slice(0, at)}/node_modules/${name}` : null;
}

function readPackage(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  let license = pkg.license;
  if (license && typeof license === "object") license = license.type;
  if (!license && Array.isArray(pkg.licenses)) {
    license = pkg.licenses.map((l) => (typeof l === "string" ? l : l.type)).join(" OR ");
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f) && fs.statSync(path.join(dir, f)).isFile())
    .sort();
  const texts = files.map((f) => ({
    file: f,
    text: fs.readFileSync(path.join(dir, f), "utf8").replace(/\r\n?/g, "\n").trim(),
  }));
  let repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  if (repo) {
    repo = repo
      .replace(/^git\+/, "")
      .replace(/^git:\/\//, "https://")
      .replace(/^github:/, "https://github.com/")
      .replace(/\.git$/, "");
    if (/^[\w.-]+\/[\w.-]+$/.test(repo)) repo = `https://github.com/${repo}`;
    if (!/^https?:\/\//.test(repo)) repo = undefined;
  }
  return { name: pkg.name, version: pkg.version, license: license ?? null, url: repo ?? pkg.homepage, texts };
}

function licenseAllowed(expr, extra = new Set()) {
  if (!expr) return false;
  const clean = expr.replace(/[()]/g, " ").trim();
  return clean
    .split(/\s+OR\s+/)
    .some((alt) => alt.split(/\s+AND\s+/).every((term) => ALLOWED_LICENSES.has(term.trim()) || extra.has(term.trim())));
}

function resolvePackageDir(name) {
  const dir = path.join(root, "node_modules", name);
  return fs.existsSync(path.join(dir, "package.json")) ? dir : null;
}

async function collect() {
  const [esb, web] = await Promise.all([esbuildInputs(), viteInputs()]);
  const byArea = { ...esb, webview: web };
  /** package dir -> set of areas */
  const packages = new Map();
  for (const [area, files] of Object.entries(byArea)) {
    let usedNodeModules = false;
    for (const file of files) {
      const dir = packageRootOf(file);
      if (!dir) continue;
      usedNodeModules = true;
      if (!packages.has(dir)) packages.set(dir, new Set());
      packages.get(dir).add(area);
    }
    if (!usedNodeModules) continue;
    for (const helper of RUNTIME_HELPERS[area] ?? []) {
      const dir = resolvePackageDir(helper);
      if (!dir) continue;
      const key = dir.replaceAll("\\", "/");
      if (!packages.has(key)) packages.set(key, new Set());
      packages.get(key).add(`${area} (runtime helpers)`);
    }
  }
  const list = [...packages].map(([dir, areas]) => {
    const pkg = { ...readPackage(dir), areas: [...areas].sort(), dirs: [dir] };
    // Only a bundler's own small runtime ships, not the dependencies it bundles into its own CLI: keep its main
    // license and drop the list of licenses of its bundled dependencies (Vite's LICENSE.md is mostly that list).
    if (pkg.areas.every((a) => a.endsWith("(runtime helpers)"))) {
      pkg.texts = pkg.texts
        .filter((t) => /^licen[cs]e(\.md|\.txt)?$/i.test(t.file))
        .map((t) => ({ ...t, text: t.text.split(/^#+\s.*bundled dependencies.*$/im)[0].trim() }));
    }
    return pkg;
  });
  // The same name@version can be reached through several paths (nested node_modules): keep one.
  const unique = new Map();
  for (const pkg of list) {
    const key = `${pkg.name}@${pkg.version}`;
    const prev = unique.get(key);
    if (prev) {
      prev.areas = [...new Set([...prev.areas, ...pkg.areas])].sort();
      prev.dirs.push(...pkg.dirs);
    } else unique.set(key, pkg);
  }
  const pkgs = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return { pkgs, shiki: await shikiAssets(web) };
}

// ---- Shiki grammars and themes ------------------------------------------------------------------------------------

/** Grammars and themes as Shiki inlines them: `JSON.parse("…")` in each module of @shikijs/langs or @shikijs/themes. */
function inlineJson(file) {
  const src = fs.readFileSync(file, "utf8");
  return [...src.matchAll(/JSON\.parse\(("(?:[^"\\]|\\.)*")\)/g)].map((m) => JSON.parse(JSON.parse(m[1])));
}

function sortedJson(value) {
  const sort = (v) =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort(v[k])]),
          )
        : v;
  return JSON.stringify(sort(value));
}

/**
 * tm-grammars' and tm-themes' NOTICE files: one section per upstream license, each naming the files it covers.
 * Returns file name (without .json) -> { spdx, url, text }.
 */
function readNotice(file) {
  const byFile = new Map();
  const text = fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
  // Sections start with a line of `=` followed by `Files:`; license texts can contain lines of `=` of their own.
  for (const block of text.split(/^=+\n(?=Files:)/m)) {
    const m = /^\s*Files:\s+(.+)\nLicense:\s+(\S+)\nSPDX:\s+(\S+)\n-{20,}\n([\s\S]*)$/.exec(block);
    if (!m) continue;
    const section = { url: m[2], spdx: m[3], text: m[4].trim() };
    for (const f of m[1].split(",")) byFile.set(f.trim().replace(/\.json$/, ""), section);
  }
  return byFile;
}

/** The bundled grammars and themes with their sources and licenses, and problems found on the way. */
async function shikiAssets(webviewFiles) {
  const problems = [];
  const kinds = [
    {
      kind: "grammar",
      pkg: "@shikijs/langs",
      meta: "tm-grammars",
      dir: "grammars",
      ignore: ["aliases", "embeddedLangs", "embeddedLangsLazy"],
    },
    { kind: "theme", pkg: "@shikijs/themes", meta: "tm-themes", dir: "themes", ignore: [] },
  ];
  const result = { grammars: [], themes: [], versions: {}, problems };
  for (const k of kinds) {
    const files = [
      ...new Set(
        webviewFiles
          .map((f) => f.replaceAll("\\", "/"))
          .filter((f) => f.includes(`/node_modules/${k.pkg}/dist/`) && /\.mjs$/.test(f)),
      ),
    ];
    if (files.length === 0) continue;
    const metaDir = resolvePackageDir(k.meta);
    if (!metaDir) {
      problems.push(`${k.meta} is not installed (npm ci): it describes the ${k.kind}s that ${k.pkg} bundles`);
      continue;
    }
    const metaPkg = JSON.parse(fs.readFileSync(path.join(metaDir, "package.json"), "utf8"));
    const shikiPkg = JSON.parse(fs.readFileSync(path.join(packageRootOf(files[0]), "package.json"), "utf8"));
    result.versions[k.meta] = metaPkg.version;
    result.versions[k.pkg] = shikiPkg.version;
    const mod = await import(pathToFileURL(path.join(metaDir, "index.js")).href);
    const metas = [...(mod.grammars ?? []), ...(mod.injections ?? []), ...(mod.themes ?? [])];
    const notice = readNotice(path.join(metaDir, "NOTICE"));
    const seen = new Set();
    for (const file of files) {
      // A module without an inline JSON re-exports another one (an alias such as batch → bat).
      for (const item of inlineJson(file)) {
        const name = item.name;
        if (seen.has(name)) continue;
        seen.add(name);
        const meta = metas.find((m) => m.name === name);
        if (!meta) {
          problems.push(`${k.kind} ${name}: not in ${k.meta}@${metaPkg.version}`);
          continue;
        }
        const theirs = path.join(metaDir, k.dir, `${name}.json`);
        const ours = { ...item };
        for (const key of k.ignore) delete ours[key];
        if (!fs.existsSync(theirs) || sortedJson(ours) !== sortedJson(JSON.parse(fs.readFileSync(theirs, "utf8")))) {
          problems.push(
            `${k.kind} ${name}: ${k.pkg}@${shikiPkg.version} differs from ${k.meta}@${metaPkg.version}; install the ` +
              `${k.meta} version that this Shiki release was built from`,
          );
          continue;
        }
        const section = notice.get(name);
        const override = k.kind === "grammar" ? GRAMMAR_LICENSE_OVERRIDES[name] : undefined;
        const license = override?.license ?? meta.license ?? section?.spdx;
        const text = override?.text ?? section?.text;
        const entry = {
          name,
          displayName: meta.displayName ?? item.displayName ?? name,
          source: meta.source,
          license,
          licenseUrl: override?.licenseUrl ?? meta.licenseUrl ?? section?.url,
          text,
        };
        if (!license || license === "NOASSERTION") {
          problems.push(
            `${k.kind} ${name}: ${k.meta} states no license (check it and add it to GRAMMAR_LICENSE_OVERRIDES)`,
          );
        } else if (!licenseAllowed(license, ALLOWED_GRAMMAR_LICENSES)) {
          problems.push(`${k.kind} ${name}: license "${license}" is not allowed`);
        } else if (!text) {
          problems.push(
            `${k.kind} ${name}: no license text in ${k.meta}'s NOTICE (add one to GRAMMAR_LICENSE_OVERRIDES)`,
          );
        }
        result[`${k.kind}s`].push(entry);
      }
    }
  }
  result.grammars.sort((a, b) => a.name.localeCompare(b.name));
  result.themes.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}

// ---- notices ------------------------------------------------------------------------------------------------------

function fenced(text) {
  const fence = text.includes("```") ? "````" : "```";
  return [`${fence}text`, text, fence];
}

/** "a", "a and b", "a, b and c". */
function listNames(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** `owner/repo` for a GitHub URL, for compact tables. */
function repoLabel(url) {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)/.exec(url ?? "");
  return m ? m[1] : url;
}

function renderShiki(shiki) {
  const entries = [...shiki.grammars, ...shiki.themes];
  if (entries.length === 0) return [];
  const label = (license) => LICENSE_LABELS[license] ?? license;
  const lines = [
    "",
    "## Syntax grammars and color themes bundled with Shiki",
    "",
    "The chat highlights code with Shiki. `@shikijs/langs` and `@shikijs/themes` (listed above) are MIT as packages,",
    "but each grammar and theme in them comes from another project and keeps that project's license. The ones",
    "Pi Atelier bundles (`dist/webview/chunks/`) are listed here, unmodified, with their sources and licenses as",
    `recorded in tm-grammars ${shiki.versions["tm-grammars"]} and tm-themes ${shiki.versions["tm-themes"]}`,
    "(https://github.com/shikijs/textmate-grammars-themes), the collections Shiki's packages are generated from.",
    "Each source link points at the upstream file and commit.",
    "",
    "| Grammar | Source | License |",
    "| --- | --- | --- |",
  ];
  for (const g of shiki.grammars)
    lines.push(`| ${g.name} | [${repoLabel(g.source)}](${g.source}) | ${label(g.license)} |`);
  lines.push("", "| Theme | Source | License |", "| --- | --- | --- |");
  for (const t of shiki.themes)
    lines.push(`| ${t.name} | [${repoLabel(t.source)}](${t.source}) | ${label(t.license)} |`);

  const mpl = entries.filter((e) => /\bMPL-2\.0\b/.test(e.license));
  if (mpl.length > 0) {
    lines.push(
      "",
      "### Source Code Form of the MPL-2.0 files",
      "",
      `${listNames(mpl.map((e) => e.name))} ${mpl.length === 1 ? "is" : "are"} covered by the Mozilla Public License 2.0`,
      "(text below). Pi Atelier does not modify them: they ship as tm-grammars publishes them (JSON), inlined into a",
      "JavaScript module by Shiki. Their Source Code Form is available from the upstream files and commits:",
      "",
    );
    for (const e of mpl) lines.push(`- ${e.name}: ${e.source}`);
    lines.push(
      "",
      `The same files, as shipped, are ${listNames(mpl.map((e) => `\`grammars/${e.name}.json\``))} in the npm package`,
      `tm-grammars ${shiki.versions["tm-grammars"]} (https://www.npmjs.com/package/tm-grammars).`,
    );
  }

  // One copy of each distinct license text, with the grammars and themes it covers.
  const texts = new Map();
  for (const e of entries) {
    const key = e.text;
    if (!texts.has(key)) texts.set(key, { license: e.license, url: e.licenseUrl, names: [] });
    texts.get(key).names.push(e.name);
  }
  lines.push("", "### License texts");
  for (const [text, t] of texts) {
    lines.push("", `For ${t.names.join(", ")} (${label(t.license)}, ${t.url}):`, "", ...fenced(text));
  }
  return lines;
}

function render(pkgs, shiki) {
  const lines = [
    "# Third-party notices",
    "",
    "Pi Atelier bundles the open source packages listed below into its extension files (`dist/`). Their licenses",
    "and notices follow, then the syntax grammars and color themes that come with Shiki and the code adapted from",
    "Pi. This file is generated by `npm run notices` (`scripts/gen-third-party.mjs`) from the esbuild and Vite",
    "builds; do not edit it by hand.",
    "",
    "Pi Atelier itself is licensed under the MIT License (see `LICENSE`). Pi, the coding agent it runs, is not",
    "bundled: it is installed separately and has its own license.",
    "",
    "| Package | Version | License | Bundled into |",
    "| --- | --- | --- | --- |",
  ];
  for (const p of pkgs) {
    const name = p.url ? `[${p.name}](${p.url})` : p.name;
    lines.push(`| ${name} | ${p.version} | ${p.license} | ${p.areas.join(", ")} |`);
  }
  for (const p of pkgs) {
    lines.push("", `## ${p.name} ${p.version}`, "", `License: ${p.license}`);
    if (p.url) lines.push("", `Source: ${p.url}`);
    if (p.texts.length === 0) {
      lines.push("", "_The package contains no license file. Its package.json declares the license above._");
    }
    for (const t of p.texts) lines.push("", `${t.file}:`, "", ...fenced(t.text));
  }
  lines.push(...renderShiki(shiki));
  lines.push(
    "",
    "## Code adapted from Pi",
    "",
    ADAPTED_FROM_PI.what,
    "",
    `License: ${ADAPTED_FROM_PI.license}`,
    "",
    `Source: ${ADAPTED_FROM_PI.source}`,
    "",
    ...fenced(ADAPTED_FROM_PI.text),
  );
  return `${lines.join("\n")}\n`;
}

// ---- npm audit ----------------------------------------------------------------------------------------------------

/** Advisories that npm audit reports for a package folder that is bundled. */
function auditBundled(pkgs) {
  const WIN = process.platform === "win32";
  // Vite's build sets NODE_ENV=production, which makes npm leave out devDependencies: every package here is one.
  const { NODE_ENV: _, ...env } = process.env;
  const args = ["audit", "--json", "--package-lock-only", "--include=dev"];
  const result = spawnSync(WIN ? "npm.cmd" : "npm", args, {
    cwd: root,
    env,
    encoding: "utf8",
    shell: WIN,
    maxBuffer: 64 << 20,
  });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    console.error(`npm audit failed:\n${(result.stderr || result.stdout || "").trim()}`);
    process.exit(1);
  }
  if (report.error) {
    console.error(`npm audit failed: ${report.error.summary ?? JSON.stringify(report.error)}`);
    process.exit(1);
  }
  const bundled = new Map();
  for (const p of pkgs) for (const dir of p.dirs) bundled.set(path.relative(root, dir).replaceAll("\\", "/"), p);
  const found = [];
  for (const vuln of Object.values(report.vulnerabilities ?? {})) {
    // `via` lists advisories (objects) and vulnerable dependencies (names); only the package's own advisories count
    // here, because a vulnerable dependency that is bundled is reported under its own name.
    const advisories = vuln.via.filter((v) => typeof v === "object");
    if (advisories.length === 0) continue;
    for (const node of vuln.nodes ?? []) {
      const p = bundled.get(node);
      if (!p) continue;
      for (const a of advisories) found.push(`${p.name}@${p.version} (${node}): ${a.severity}, ${a.title} ${a.url}`);
    }
  }
  return { found, total: Object.keys(report.vulnerabilities ?? {}).length };
}

// ---- main ---------------------------------------------------------------------------------------------------------

const { pkgs, shiki } = await collect();
const problems = [...shiki.problems];
for (const p of pkgs) {
  if (!p.license) problems.push(`${p.name}@${p.version}: no license in package.json`);
  else if (!licenseAllowed(p.license)) problems.push(`${p.name}@${p.version}: license "${p.license}" is not allowed`);
}
if (problems.length > 0) {
  console.error(`third-party licenses:\n  ${problems.join("\n  ")}`);
  console.error("Extend the allow-lists in scripts/gen-third-party.mjs only after checking the license.");
  process.exit(1);
}

const counts = `${pkgs.length} packages, ${shiki.grammars.length} grammars, ${shiki.themes.length} themes`;
if (audit) {
  const { found, total } = auditBundled(pkgs);
  if (found.length > 0) {
    console.error(`bundled packages with known advisories:\n  ${found.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`audit ok: no advisory for the ${pkgs.length} bundled packages (npm audit reports ${total} elsewhere)`);
} else {
  const text = render(pkgs, shiki);
  const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
  if (check) {
    if (current !== text) {
      console.error("THIRD_PARTY_NOTICES.md is stale (run npm run notices)");
      process.exit(1);
    }
    console.log(`notices ok (${counts})`);
  } else {
    if (current !== text) fs.writeFileSync(OUTPUT, text);
    console.log(`${current === text ? "unchanged" : "wrote"} THIRD_PARTY_NOTICES.md (${counts})`);
  }
}
