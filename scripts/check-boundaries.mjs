// Enforces the layering rules between the four source areas.
//   shared         : imports nothing outside src/shared (no vscode, no node:, no npm runtime deps except pure-data libs listed below)
//   host           : may import shared; never webview or pi-extensions
//   pi-extensions  : may import shared; never vscode, host or webview
//   webview        : may import shared; never vscode, node:, host or pi-extensions
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "src");

/** Pure, platform-neutral packages that src/shared is allowed to import. */
const SHARED_ALLOWED_PACKAGES = new Set(["diff", "partial-json", "jsonc-parser"]);

const NODE_BUILTINS =
  /^(node:|fs$|path$|os$|child_process$|net$|http$|https$|crypto$|url$|util$|stream$|events$|buffer$)/;

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function areaOf(file) {
  const rel = path.relative(src, file).split(path.sep);
  return rel[0];
}

function specifiers(text) {
  const out = [];
  // Static imports/exports must start a line, so import-like text inside string literals is not matched.
  const staticRe = /^[ \t]*(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  // Dynamic import()/require() not directly preceded by a quote, backtick, dot or identifier character.
  const dynamicRe = /(?<![\w$.'"`])(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of text.matchAll(staticRe)) out.push(m[1]);
  for (const m of text.matchAll(dynamicRe)) out.push(m[1]);
  return out;
}

function targetArea(file, spec) {
  if (spec.startsWith("@shared/") || spec === "@shared") return "shared";
  if (!spec.startsWith(".")) return null;
  const abs = path.resolve(path.dirname(file), spec);
  if (!abs.startsWith(src + path.sep)) return "outside";
  return path.relative(src, abs).split(path.sep)[0];
}

const errors = [];
for (const file of walk(src)) {
  const area = areaOf(file);
  const isTest = /\.test\.(ts|tsx)$/.test(file);
  const text = fs.readFileSync(file, "utf8");
  for (const spec of specifiers(text)) {
    const rel = path.relative(root, file);
    const to = targetArea(file, spec);
    const bare = !spec.startsWith(".") && !spec.startsWith("@shared");
    const pkg = bare ? (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]) : null;
    const fail = (why) => errors.push(`${rel}: imports "${spec}" — ${why}`);

    if (area === "shared") {
      if (to && to !== "shared") fail("shared must not import other areas");
      if (bare && !isTest) {
        if (spec === "vscode" || NODE_BUILTINS.test(spec)) fail("shared must stay platform-neutral");
        else if (!SHARED_ALLOWED_PACKAGES.has(pkg))
          fail("package not on the shared allow-list (scripts/check-boundaries.mjs)");
      }
    } else if (area === "host") {
      if (to === "webview" || to === "pi-extensions") fail("host must not import webview or pi-extensions code");
    } else if (area === "pi-extensions") {
      if (spec === "vscode") fail("pi-extensions run inside Pi, not VS Code");
      if (to === "host" || to === "webview") fail("pi-extensions must not import host or webview code");
    } else if (area === "webview") {
      if (spec === "vscode") fail("webview cannot import the vscode module");
      if (!isTest && NODE_BUILTINS.test(spec)) fail("webview runs in a browser sandbox");
      if (to === "host" || to === "pi-extensions") fail("webview must not import host or pi-extensions code");
    }
  }
}

if (errors.length > 0) {
  console.error(`Boundary violations (${errors.length}):`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
console.log("boundaries ok");
