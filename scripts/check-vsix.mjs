// Inspects a packaged .vsix: every entry is on the allow-list, the required files are present, nothing ships a source
// map, the published build has no test hooks, and the size stays within budget.
//
//   node scripts/check-vsix.mjs                 the one .vsix in the repository root (after `npm run package`)
//   node scripts/check-vsix.mjs <file.vsix>     that file (npm run check:vsix -- <file.vsix>)
//
// The VSIX is read with Node's own zlib, so no `unzip` is needed (Windows included).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUDGET_BYTES = 3 * 1024 * 1024;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function vsixPath() {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  if (args.length > 1) fail("usage: node scripts/check-vsix.mjs [file.vsix]");
  if (args.length === 1) {
    const file = path.resolve(args[0]);
    if (!fs.existsSync(file)) fail(`no such file: ${file}`);
    return file;
  }
  const found = fs.readdirSync(root).filter((f) => f.endsWith(".vsix"));
  if (found.length !== 1) {
    fail(`expected exactly one .vsix in the repository root, found ${found.length} (or pass the file as an argument)`);
  }
  return path.join(root, found[0]);
}

// ---- zip reading (central directory, stored and deflated entries; a VSIX needs no ZIP64) ---------------------------

function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail("not a zip archive (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || at === 0xffffffff) fail("ZIP64 archives are not supported");
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) fail("corrupt central directory");
    const method = buf.readUInt16LE(at + 10);
    const compressed = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    entries.set(name, { method, compressed, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  const read = (name) => {
    const e = entries.get(name);
    if (!e) return undefined;
    if (buf.readUInt32LE(e.local) !== 0x04034b50) fail(`corrupt local header: ${name}`);
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const data = buf.subarray(start, start + e.compressed);
    if (e.method === 0) return data;
    if (e.method === 8) return zlib.inflateRawSync(data);
    fail(`unsupported compression method ${e.method}: ${name}`);
  };
  return { names: [...entries.keys()], read };
}

const vsix = vsixPath();
const buf = fs.readFileSync(vsix);
const zip = readZip(buf);
const entries = zip.names;
const readText = (name) => zip.read(name)?.toString("utf8");
const problems = [];

// ---- allow-list -----------------------------------------------------------------------------------------------------

// Every entry must match one of these. .vscodeignore decides what goes in; this is the independent check that nothing
// else does (sources, tests, docs, scripts, nested node_modules, source maps, build metadata, screenshots, …).
const LANG = "[a-z]{2}(?:-[a-z0-9]+)?";
const ALLOWED = [
  /^\[Content_Types\]\.xml$/,
  /^extension\.vsixmanifest$/,
  /^extension\/package\.json$/,
  new RegExp(`^extension/package\\.nls(?:\\.${LANG})?\\.json$`, "i"),
  /^extension\/(?:readme\.md|README\.ja\.md|changelog\.md|LICENSE\.txt|THIRD_PARTY_NOTICES\.md)$/,
  /^extension\/dist\/extension\.js$/,
  /^extension\/dist\/pi-extensions\/[\w-]+\.mjs$/,
  /^extension\/dist\/webview\/(?:chat|settings)\.js$/,
  /^extension\/dist\/webview\/\.vite\/manifest\.json$/,
  /^extension\/dist\/webview\/chunks\/[\w.-]+\.js$/,
  /^extension\/dist\/webview\/assets\/[\w.-]+\.(?:css|woff2?|ttf)$/,
  new RegExp(`^extension/l10n/bundle\\.l10n(?:\\.${LANG})?\\.json$`, "i"),
  /^extension\/media\/icon\.png$/,
  new RegExp(`^extension/media/walkthrough/${LANG}/[\\w-]+\\.(?:md|png|svg)$`),
];
for (const entry of entries) {
  if (entry.endsWith("/")) continue;
  if (/\.map$/i.test(entry)) problems.push(`source map: ${entry}`);
  else if (!ALLOWED.some((re) => re.test(entry))) problems.push(`not on the allow-list: ${entry}`);
}

// ---- required files -------------------------------------------------------------------------------------------------

const required = [
  "extension/package.json",
  "extension/package.nls.json",
  "extension/package.nls.ja.json",
  "extension/dist/extension.js",
  "extension/dist/pi-extensions/bridge.mjs",
  "extension/dist/pi-extensions/guard.mjs",
  "extension/dist/pi-extensions/web.mjs",
  "extension/dist/pi-extensions/web-extract.mjs",
  "extension/dist/webview/chat.js",
  "extension/dist/webview/settings.js",
  "extension/dist/webview/.vite/manifest.json",
  "extension/l10n/bundle.l10n.json",
  "extension/l10n/bundle.l10n.ja.json",
  "extension/LICENSE.txt",
  "extension/readme.md",
  "extension/README.ja.md",
  "extension/changelog.md",
  "extension/THIRD_PARTY_NOTICES.md",
  ...manifestFiles(),
];
const lower = new Set(entries.map((e) => e.toLowerCase()));
for (const file of required) if (!lower.has(file.toLowerCase())) problems.push(`missing: ${file}`);

/**
 * Files the packaged manifest points at: the icon and every walkthrough media file. Walkthrough media paths may be
 * `%key%` references (localized per language), so both packaged nls files are consulted.
 */
function manifestFiles() {
  const json = (name) => {
    const text = readText(name);
    try {
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      problems.push(`not valid JSON: ${name}`);
      return undefined;
    }
  };
  const pkg = json("extension/package.json");
  if (!pkg) return [];
  const bundles = [json("extension/package.nls.json"), json("extension/package.nls.ja.json")].filter(Boolean);
  const resolve = (value) => {
    const m = /^%(.+)%$/.exec(value);
    return m ? bundles.map((b) => b[m[1]]).filter((v) => typeof v === "string") : [value];
  };
  const files = [];
  if (pkg.icon) files.push(pkg.icon);
  else problems.push("package.json has no icon");
  for (const walkthrough of pkg.contributes?.walkthroughs ?? []) {
    for (const step of walkthrough.steps ?? []) {
      for (const key of ["markdown", "image", "svg"]) {
        const value = step.media?.[key];
        if (typeof value === "string") files.push(...resolve(value));
        else if (value && typeof value === "object") files.push(...Object.values(value).flatMap(resolve));
      }
    }
  }
  return [...new Set(files)].map((f) => `extension/${f.replace(/^\.\//, "")}`);
}

// ---- contents -------------------------------------------------------------------------------------------------------

// No source maps, and no references to them: a `sourceMappingURL` comment points at a file that does not ship, and an
// inline map would ship the sources.
for (const entry of entries) {
  if (!/\.(?:m?js|css)$/i.test(entry)) continue;
  if (/[#@]\s*sourceMappingURL=/.test(readText(entry) ?? "")) problems.push(`sourceMappingURL in ${entry}`);
}

// The published build has no test hooks (security audit 2026-12-03, C-7): `npm run package` builds with
// `--production`, which compiles out the integration-test API and the web tools' test endpoint overrides.
const host = readText("extension/dist/extension.js");
if (host?.includes("PIA_TEST_API")) {
  problems.push("dist/extension.js still holds the test API (build with --production)");
}
// In the web extension's sources, the only `.endpoints` member access is the override that points web_search and
// web_fetch at the tests' fake servers (src/pi-extensions/web/env.ts). The production build must not contain it, not
// even as unreachable code.
const web = readText("extension/dist/pi-extensions/web.mjs");
if (web !== undefined && /\.endpoints\b/.test(web)) {
  problems.push("dist/pi-extensions/web.mjs still holds the test endpoint override (build with --production)");
}

// ---- size -----------------------------------------------------------------------------------------------------------

const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
console.log(`${path.basename(vsix)}: ${kb(buf.length)} (${entries.length} entries, budget ${kb(BUDGET_BYTES)})`);
if (buf.length > BUDGET_BYTES) problems.push(`size ${kb(buf.length)} exceeds budget ${kb(BUDGET_BYTES)}`);

if (problems.length > 0) fail(problems.join("\n"));
console.log("vsix ok");
