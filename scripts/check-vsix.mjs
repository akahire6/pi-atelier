// Inspects the packaged .vsix: required files are present, nothing unexpected ships, and the size
// stays within budget. Run after `npm run package`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUDGET_BYTES = 3 * 1024 * 1024;

const vsixFiles = fs.readdirSync(root).filter((f) => f.endsWith(".vsix"));
if (vsixFiles.length !== 1) {
  console.error(`expected exactly one .vsix in the repository root, found ${vsixFiles.length}`);
  process.exit(1);
}
const vsix = path.join(root, vsixFiles[0]);
const size = fs.statSync(vsix).size;

// A .vsix is a zip archive. `unzip -Z1` lists entry names; fall back to vsce's own listing.
function listEntries() {
  try {
    return execFileSync("unzip", ["-Z1", vsix], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    const out = execFileSync("npx", ["--no-install", "vsce", "ls", "--no-dependencies"], {
      cwd: root,
      encoding: "utf8",
    });
    return out
      .split("\n")
      .filter(Boolean)
      .map((f) => `extension/${f}`);
  }
}

const entries = listEntries();
const problems = [];

const required = [
  "extension/package.json",
  "extension/package.nls.json",
  "extension/package.nls.ja.json",
  "extension/dist/extension.js",
  "extension/dist/pi-extensions/bridge.mjs",
  "extension/dist/webview/chat.js",
  "extension/dist/webview/.vite/manifest.json",
  "extension/LICENSE.txt",
];
for (const file of required) {
  if (!entries.some((e) => e.toLowerCase() === file.toLowerCase())) problems.push(`missing: ${file}`);
}

const forbidden = [
  /^extension\/src\//,
  /^extension\/test\//,
  /^extension\/node_modules\//,
  /\.map$/,
  /^extension\/dist\/meta\//,
  /\.tsx?$/,
  /(^|\/)\.env/,
];
for (const entry of entries) {
  if (forbidden.some((re) => re.test(entry))) problems.push(`should not ship: ${entry}`);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
console.log(`${path.basename(vsix)}: ${kb(size)} (${entries.length} entries, budget ${kb(BUDGET_BYTES)})`);
if (size > BUDGET_BYTES) problems.push(`size ${kb(size)} exceeds budget ${kb(BUDGET_BYTES)}`);

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("vsix ok");
