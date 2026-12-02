// Generates THIRD_PARTY_NOTICES.md: the license of every npm package whose code is bundled into dist/.
//
//   node scripts/gen-third-party.mjs           write THIRD_PARTY_NOTICES.md   (npm run notices)
//   node scripts/gen-third-party.mjs --check   fail when it is stale           (npm run notices:check)
//
// Both fail when a bundled package has a license outside ALLOWED_LICENSES or no license information.
//
// What is bundled is taken from the bundlers themselves, not from package.json: the script runs the same builds as
// `npm run build` in memory (nothing is written to dist/) and collects the modules they include:
//   - esbuild metafiles for the extension host and the Pi extensions (the config mirrors esbuild.mjs; keep the two in
//     step: entry points, externals, alias and mainFields decide which packages are bundled)
//   - the Vite/Rolldown build of the webviews (vite.config.mts, used as is), via each output chunk's module list
//     and the CSS it imports (fonts and other assets come from the same packages)
// Production builds skip dist/meta, so reading metafiles from disk is not an option.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = path.join(root, "THIRD_PARTY_NOTICES.md");
const check = process.argv.includes("--check");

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

function licenseAllowed(expr) {
  if (!expr) return false;
  const clean = expr.replace(/[()]/g, " ").trim();
  return clean
    .split(/\s+OR\s+/)
    .some((alt) => alt.split(/\s+AND\s+/).every((term) => ALLOWED_LICENSES.has(term.trim())));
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
    const pkg = { ...readPackage(dir), areas: [...areas].sort() };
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
    if (prev) prev.areas = [...new Set([...prev.areas, ...pkg.areas])].sort();
    else unique.set(key, pkg);
  }
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function render(pkgs) {
  const lines = [
    "# Third-party notices",
    "",
    "Pi Atelier bundles the open source packages listed below into its extension files (`dist/`). Their licenses",
    "and notices follow. This file is generated by `npm run notices` (`scripts/gen-third-party.mjs`) from the",
    "esbuild and Vite builds; do not edit it by hand.",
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
    for (const t of p.texts) {
      const fence = t.text.includes("```") ? "````" : "```";
      lines.push("", `${t.file}:`, "", `${fence}text`, t.text, fence);
    }
  }
  return `${lines.join("\n")}\n`;
}

const pkgs = await collect();
const problems = [];
for (const p of pkgs) {
  if (!p.license) problems.push(`${p.name}@${p.version}: no license in package.json`);
  else if (!licenseAllowed(p.license)) problems.push(`${p.name}@${p.version}: license "${p.license}" is not allowed`);
}
if (problems.length > 0) {
  console.error(`third-party licenses:\n  ${problems.join("\n  ")}`);
  console.error("Add the license to ALLOWED_LICENSES in scripts/gen-third-party.mjs only after checking it.");
  process.exit(1);
}

const text = render(pkgs);
const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
if (check) {
  if (current !== text) {
    console.error("THIRD_PARTY_NOTICES.md is stale (run npm run notices)");
    process.exit(1);
  }
  console.log(`notices ok (${pkgs.length} packages)`);
} else {
  if (current !== text) fs.writeFileSync(OUTPUT, text);
  console.log(`${current === text ? "unchanged" : "wrote"} THIRD_PARTY_NOTICES.md (${pkgs.length} packages)`);
}
