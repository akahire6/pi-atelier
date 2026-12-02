// Assembles package.json `contributes` / `activationEvents` and the package.nls*.json files
// from the fragments in contrib/. Each area owns its own fragment files, so parallel work
// never edits package.json directly.
//
//   contrib/<area>.json         { "contributes": {...}, "activationEvents": [...] }
//   contrib/<area>.nls.json     { "<key>": "English text" }
//   contrib/<area>.nls.ja.json  { "<key>": "日本語テキスト" }
//
// Merge rules: objects merge recursively, arrays concatenate, conflicting scalars are an error.
// Run with --check to fail when the generated output differs from what is on disk.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contribDir = path.join(root, "contrib");
const check = process.argv.includes("--check");

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${path.relative(root, file)}: ${err.message}`);
  }
}

function merge(target, source, where) {
  for (const [key, value] of Object.entries(source)) {
    const at = `${where}.${key}`;
    if (!(key in target)) {
      target[key] = structuredClone(value);
    } else if (Array.isArray(target[key]) && Array.isArray(value)) {
      target[key].push(...structuredClone(value));
    } else if (isObject(target[key]) && isObject(value)) {
      merge(target[key], value, at);
    } else if (JSON.stringify(target[key]) !== JSON.stringify(value)) {
      throw new Error(`conflicting values at ${at}`);
    }
  }
  return target;
}

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const files = fs.readdirSync(contribDir).sort();
const contributes = {};
const activationEvents = [];
const nls = {};
const nlsJa = {};

for (const name of files) {
  const file = path.join(contribDir, name);
  if (name.endsWith(".nls.ja.json")) mergeFlat(nlsJa, readJson(file), name);
  else if (name.endsWith(".nls.json")) mergeFlat(nls, readJson(file), name);
  else if (name.endsWith(".json")) {
    const frag = readJson(file);
    if (frag.contributes) merge(contributes, frag.contributes, `${name}:contributes`);
    if (Array.isArray(frag.activationEvents)) activationEvents.push(...frag.activationEvents);
  }
}

function mergeFlat(target, source, name) {
  for (const [key, value] of Object.entries(source)) {
    if (key in target && target[key] !== value) throw new Error(`${name}: duplicate nls key "${key}"`);
    target[key] = value;
  }
}

// Every %key% referenced by the manifest must exist in both languages.
const referenced = new Set();
JSON.stringify(contributes).replace(/%([A-Za-z0-9_.-]+)%/g, (_, key) => referenced.add(key));
const pkgPath = path.join(root, "package.json");
const pkg = readJson(pkgPath);
JSON.stringify({ a: pkg.displayName, b: pkg.description, c: pkg.capabilities }).replace(
  /%([A-Za-z0-9_.-]+)%/g,
  (_, key) => referenced.add(key),
);
const problems = [];
for (const key of referenced) {
  if (!(key in nls)) problems.push(`missing English nls key: ${key}`);
  if (!(key in nlsJa)) problems.push(`missing Japanese nls key: ${key}`);
}
for (const key of Object.keys(nlsJa)) if (!(key in nls)) problems.push(`Japanese-only nls key: ${key}`);
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

pkg.contributes = contributes;
pkg.activationEvents = [...new Set(activationEvents)];

const sortKeys = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
const outputs = [
  [pkgPath, `${JSON.stringify(pkg, null, 2)}\n`],
  [path.join(root, "package.nls.json"), `${JSON.stringify(sortKeys(nls), null, 2)}\n`],
  [path.join(root, "package.nls.ja.json"), `${JSON.stringify(sortKeys(nlsJa), null, 2)}\n`],
];

let stale = 0;
for (const [file, text] of outputs) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (current === text) continue;
  if (check) {
    stale++;
    console.error(`stale: ${path.relative(root, file)} (run npm run gen:manifest)`);
  } else {
    fs.writeFileSync(file, text);
    console.log(`wrote ${path.relative(root, file)}`);
  }
}
if (check && stale > 0) process.exit(1);
if (!check) console.log(`manifest ok (${Object.keys(nls).length} nls keys)`);
