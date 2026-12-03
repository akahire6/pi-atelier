// Builds the extension host bundle and the bundled Pi extensions.
// The webview is built separately by Vite (see vite.config.ts).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

const common = {
  bundle: true,
  absWorkingDir: root,
  sourcemap: production ? false : "linked",
  minify: production,
  logLevel: "info",
  metafile: true,
  alias: { "@shared": path.join(root, "src/shared") },
  // Test hooks (the integration-test API, web endpoint overrides) are compiled out of the published build
  // (security audit 2026-12-03, C-7).
  define: { PIA_TEST_HOOKS: production ? "false" : "true" },
};

/** Extension host: CommonJS, runs inside VS Code's extension host (Node 20+). */
const hostConfig = {
  ...common,
  entryPoints: ["src/host/extension.ts"],
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  // Prefer ESM entries: jsonc-parser's UMD "main" loads ./impl/* with a runtime require that bundling breaks
  // (the extension failed to activate in VS Code with "Cannot find module './impl/format'").
  mainFields: ["module", "main"],
};

/**
 * Pi extensions: one self-contained ESM file per extension, loaded by Pi via `-e`.
 *   src/pi-extensions/<name>/index.ts        -> dist/pi-extensions/<name>.mjs
 *   src/pi-extensions/<name>/<x>.entry.ts    -> dist/pi-extensions/<name>-<x>.mjs  (lazy-loaded helpers)
 * Modules provided by Pi itself must stay external (Pi resolves them for extensions).
 */
function piEntryPoints() {
  const dir = path.join(root, "src/pi-extensions");
  const entries = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const extDir = path.join(dir, ent.name);
    if (fs.existsSync(path.join(extDir, "index.ts"))) {
      entries.push({ in: `src/pi-extensions/${ent.name}/index.ts`, out: ent.name });
    }
    for (const file of fs.readdirSync(extDir)) {
      const m = /^(.+)\.entry\.ts$/.exec(file);
      if (m) entries.push({ in: `src/pi-extensions/${ent.name}/${file}`, out: `${ent.name}-${m[1]}` });
    }
  }
  return entries;
}

const piConfig = {
  ...common,
  entryPoints: piEntryPoints(),
  outdir: "dist/pi-extensions",
  outExtension: { ".js": ".mjs" },
  platform: "node",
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
  // Bundled CommonJS dependencies may call require() for Node built-ins.
  banner: {
    js: 'import { createRequire as __piaCreateRequire } from "node:module";\nconst require = __piaCreateRequire(import.meta.url);',
  },
};

async function writeMeta(name, result) {
  if (!result.metafile || production) return;
  fs.mkdirSync(path.join(root, "dist/meta"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist/meta", `${name}.json`), JSON.stringify(result.metafile));
}

// A production build starts from empty output folders so stale source maps and helpers never ship.
if (production && !watch) {
  fs.rmSync(path.join(root, "dist/pi-extensions"), { recursive: true, force: true });
  fs.rmSync(path.join(root, "dist/meta"), { recursive: true, force: true });
  for (const f of ["extension.js", "extension.js.map"]) fs.rmSync(path.join(root, "dist", f), { force: true });
}

if (watch) {
  const contexts = await Promise.all([esbuild.context(hostConfig), esbuild.context(piConfig)]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("[esbuild] watching…");
} else {
  const [host, pi] = await Promise.all([esbuild.build(hostConfig), esbuild.build(piConfig)]);
  await writeMeta("host", host);
  await writeMeta("pi-extensions", pi);
}
