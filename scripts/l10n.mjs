// Runtime string bundles (vscode.l10n in the host, @vscode/l10n in the webview).
//   export  extract every l10n.t("…") call from src/host and src/webview into l10n/bundle.l10n.json
//   merge   fold the lanes' src/**/l10n.ja.json fragments into l10n/bundle.l10n.ja.json
//   check   export to a temp dir, then fail if l10n/bundle.l10n.json is stale or the Japanese bundle
//           misses (or has extra) keys
// Translations live in l10n/bundle.l10n.ja.json and are maintained by hand.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2] ?? "check";
const sources = ["src/host", "src/webview"];

function exportTo(outDir) {
  // The CLI's own entry, run with node (node_modules/.bin holds shell scripts that Windows cannot spawn directly).
  const cli = path.join(root, "node_modules/@vscode/l10n-dev/dist/cli.js");
  // The CLI warns when the package.json in its working directory names another l10n folder than --outDir, which is
  // always the case for `check` (a temp folder). Run it there instead, where there is no package.json to compare.
  execFileSync(process.execPath, [cli, "export", "--outDir", outDir, ...sources.map((s) => path.join(root, s))], {
    cwd: outDir,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const file = path.join(outDir, "bundle.l10n.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

const sorted = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
const english = path.join(root, "l10n/bundle.l10n.json");
const japanese = path.join(root, "l10n/bundle.l10n.ja.json");

/** `src/**\/l10n.ja.json` fragments written by parallel lanes (merged into the bundle by `merge`). */
function fragmentFiles(dir = path.join(root, "src"), out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) fragmentFiles(p, out);
    else if (ent.name === "l10n.ja.json") out.push(p);
  }
  return out;
}

if (mode === "export") {
  const bundle = sorted(exportTo(path.join(root, "l10n")));
  fs.writeFileSync(english, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(`l10n: ${Object.keys(bundle).length} strings`);
} else if (mode === "merge") {
  // Folds every lane fragment into l10n/bundle.l10n.ja.json. A key translated differently in two places is an error.
  const ja = fs.existsSync(japanese) ? JSON.parse(fs.readFileSync(japanese, "utf8")) : {};
  const conflicts = [];
  let added = 0;
  for (const file of fragmentFiles()) {
    const fragment = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const [key, value] of Object.entries(fragment)) {
      if (!(key in ja)) {
        ja[key] = value;
        added++;
      } else if (ja[key] !== value) {
        conflicts.push(
          `${path.relative(root, file)}: ${JSON.stringify(key)} = ${JSON.stringify(value)} vs ${JSON.stringify(ja[key])}`,
        );
      }
    }
  }
  if (conflicts.length > 0) {
    console.error(`conflicting translations:\n${conflicts.join("\n")}`);
    process.exit(1);
  }
  fs.writeFileSync(japanese, `${JSON.stringify(sorted(ja), null, 2)}\n`);
  console.log(`l10n: merged ${added} Japanese strings from ${fragmentFiles().length} fragments`);
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pia-l10n-"));
  try {
    const fresh = sorted(exportTo(tmp));
    const problems = [];
    const current = fs.existsSync(english) ? fs.readFileSync(english, "utf8") : "";
    if (current !== `${JSON.stringify(fresh, null, 2)}\n`)
      problems.push("l10n/bundle.l10n.json is stale (npm run l10n:export)");
    const ja = fs.existsSync(japanese) ? JSON.parse(fs.readFileSync(japanese, "utf8")) : {};
    for (const key of Object.keys(fresh)) if (!(key in ja)) problems.push(`missing Japanese: ${JSON.stringify(key)}`);
    for (const key of Object.keys(ja)) if (!(key in fresh)) problems.push(`unused Japanese: ${JSON.stringify(key)}`);
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      // Not process.exit(): that would skip `finally` and leave the temp folder behind.
      process.exitCode = 1;
    } else {
      console.log(`l10n ok (${Object.keys(fresh).length} strings)`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
