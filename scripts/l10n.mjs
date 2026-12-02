// Runtime string bundles (vscode.l10n in the host, @vscode/l10n in the webview).
//   export  extract every l10n.t("…") call from src/host and src/webview into l10n/bundle.l10n.json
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
  const bin = path.join(root, "node_modules/.bin/vscode-l10n-dev");
  execFileSync(bin, ["export", "--outDir", outDir, ...sources], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const file = path.join(outDir, "bundle.l10n.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

const sorted = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
const english = path.join(root, "l10n/bundle.l10n.json");
const japanese = path.join(root, "l10n/bundle.l10n.ja.json");

if (mode === "export") {
  const bundle = sorted(exportTo(path.join(root, "l10n")));
  fs.writeFileSync(english, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(`l10n: ${Object.keys(bundle).length} strings`);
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
      process.exit(1);
    }
    console.log(`l10n ok (${Object.keys(fresh).length} strings)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
