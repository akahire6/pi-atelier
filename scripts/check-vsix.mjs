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
  "extension/readme.md",
  "extension/README.ja.md",
  "extension/changelog.md",
  "extension/THIRD_PARTY_NOTICES.md",
  ...manifestFiles(),
];
for (const file of required) {
  if (!entries.some((e) => e.toLowerCase() === file.toLowerCase())) problems.push(`missing: ${file}`);
}

/**
 * Files the manifest points at: the icon and every walkthrough media file. Walkthrough media paths may be `%key%`
 * references (localized per language), so both nls files are consulted.
 */
function manifestFiles() {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  const pkg = read("package.json");
  const bundles = [read("package.nls.json"), read("package.nls.ja.json")];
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

const forbidden = [
  /^extension\/src\//,
  /^extension\/test\//,
  /^extension\/node_modules\//,
  /\.map$/,
  /^extension\/dist\/meta\//,
  /\.tsx?$/,
  /(^|\/)\.env/,
  // README screenshots and the icon source are served from the repository, not from the package.
  /^extension\/media\/(screenshots|readme|src)\//,
];
for (const entry of entries) {
  if (forbidden.some((re) => re.test(entry))) problems.push(`should not ship: ${entry}`);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
console.log(`${path.basename(vsix)}: ${kb(size)} (${entries.length} entries, budget ${kb(BUDGET_BYTES)})`);
if (size > BUDGET_BYTES) problems.push(`size ${kb(size)} exceeds budget ${kb(BUDGET_BYTES)}`);

// The published build has no test hooks (security audit 2026-12-03, C-7): `npm run package` builds with
// `--production`, which compiles the integration-test API out.
try {
  const host = execFileSync("unzip", ["-p", vsix, "extension/dist/extension.js"], {
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  if (host.includes("PIA_TEST_API"))
    problems.push("dist/extension.js still holds the test API (build with --production)");
} catch {
  problems.push("cannot read extension/dist/extension.js from the VSIX");
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("vsix ok");
