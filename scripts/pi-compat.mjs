// Pi compatibility matrix (`npm run test:pi-compat`): runs the end-to-end suite (test/e2e, real Pi + scripted mock
// model) once per Pi version and summarizes the results. For versions other than the pinned one it also type-checks
// the bundled Pi extensions (src/pi-extensions) against that version's own declarations (the repository's types
// are the pinned version's; `npm run typecheck` covers those).
//
//   npm run test:pi-compat                          the pinned devDependency and `latest`
//   npm run test:pi-compat -- 1.2.0 1.5.0 latest    these versions (exact versions, ranges or dist-tags)
//   npm run test:pi-compat -- latest -- test/e2e/bridge.test.ts    arguments after a second `--` go to Vitest
//
// Versions other than the pinned one are installed once into `.cache/pi-<version>/` (gitignored) with npm, without
// install scripts; the user's global Pi and ~/.pi/agent are never touched. Each run sets PIA_TEST_PI_BIN, which
// test/mocks/pi-harness.ts and scripts/integration-setup.mjs honor, so the same variable also runs a single suite by
// hand:
//
//   PIA_TEST_PI_BIN=.cache/pi-1.7.0/node_modules/.bin/pi npm run test:e2e
//   PIA_TEST_PI_BIN=.cache/pi-1.7.0/node_modules/.bin/pi npm run test:integration
//
// Options: --no-install (fail instead of installing a missing version), --no-build (skip `node esbuild.mjs`; the
// suite needs dist/pi-extensions), --list (print the resolved matrix and exit).
// Environment: PIA_PI_COMPAT_VERSIONS="1.0.2,latest" replaces the default matrix. On GitHub Actions the summary is
// also appended to $GITHUB_STEP_SUMMARY.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const CACHE_DIR = path.join(REPO_ROOT, ".cache");
const WIN = process.platform === "win32";
const NPM = WIN ? "npm.cmd" : "npm";

function fail(message) {
  console.error(`pi-compat: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = { versions: [], vitestArgs: [], install: true, build: true, list: false };
  const dashdash = argv.indexOf("--");
  const own = dashdash < 0 ? argv : argv.slice(0, dashdash);
  if (dashdash >= 0) options.vitestArgs = argv.slice(dashdash + 1);
  for (const arg of own) {
    if (arg === "--no-install") options.install = false;
    else if (arg === "--no-build") options.build = false;
    else if (arg === "--list") options.list = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\nimport ")[0]);
      process.exit(0);
    } else if (arg.startsWith("-")) fail(`unknown option ${arg}`);
    else options.versions.push(arg);
  }
  if (options.versions.length === 0) {
    const fromEnv = (process.env.PIA_PI_COMPAT_VERSIONS ?? "").split(/[\s,]+/).filter(Boolean);
    options.versions = fromEnv.length > 0 ? fromEnv : ["pinned", "latest"];
  }
  return options;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** The pinned devDependency as installed in node_modules. */
function pinned() {
  const pkg = readJson(path.join(REPO_ROOT, "node_modules", PI_PACKAGE, "package.json"));
  if (!pkg?.version) fail(`${PI_PACKAGE} is not installed in node_modules (run npm ci)`);
  return { version: pkg.version, bin: undefined, source: "pinned (node_modules)" };
}

function npm(args, options = {}) {
  return spawnSync(NPM, args, { cwd: REPO_ROOT, encoding: "utf8", shell: WIN, ...options });
}

/** Resolves a dist-tag or range to an exact version with `npm view`; exact versions pass through. */
function resolveVersion(spec) {
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(spec)) return spec;
  const result = npm(["view", `${PI_PACKAGE}@${spec}`, "version", "--json"]);
  if (result.status !== 0) {
    throw new Error(`cannot resolve ${PI_PACKAGE}@${spec}: ${(result.stderr || result.stdout).trim().split("\n")[0]}`);
  }
  const parsed = JSON.parse(result.stdout.trim() || "null");
  const version = Array.isArray(parsed) ? parsed.at(-1) : parsed;
  if (typeof version !== "string") throw new Error(`no published version matches ${PI_PACKAGE}@${spec}`);
  return version;
}

/** `.cache/pi-<version>`: installs the version there unless it is already present. */
function cached(version, install) {
  const prefix = path.join(CACHE_DIR, `pi-${version}`);
  const installed = () => readJson(path.join(prefix, "node_modules", PI_PACKAGE, "package.json"))?.version;
  const bin = path.join(prefix, "node_modules", ".bin", WIN ? "pi.cmd" : "pi");
  if (installed() !== version || !fs.existsSync(bin)) {
    if (!install) throw new Error(`Pi ${version} is not installed in ${path.relative(REPO_ROOT, prefix)}`);
    console.log(`\npi-compat: installing ${PI_PACKAGE}@${version} into ${path.relative(REPO_ROOT, prefix)}`);
    fs.mkdirSync(prefix, { recursive: true });
    fs.writeFileSync(
      path.join(prefix, "package.json"),
      `${JSON.stringify({ name: `pi-compat-${version}`, private: true, dependencies: { [PI_PACKAGE]: version } }, null, 2)}\n`,
    );
    // No install scripts, like the README's `npm install -g --ignore-scripts`: an unlocked tree must not run code here.
    const result = npm(
      ["install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
      { stdio: "inherit" },
    );
    if (result.status !== 0 || installed() !== version) throw new Error(`npm could not install Pi ${version}`);
  }
  return { version, bin, source: path.relative(REPO_ROOT, prefix) };
}

function resolveMatrix(specs, install) {
  const pin = pinned();
  const seen = new Set();
  const entries = [];
  for (const spec of specs) {
    let entry;
    try {
      const version = spec === "pinned" ? pin.version : resolveVersion(spec);
      entry = version === pin.version ? pin : cached(version, install);
    } catch (error) {
      entry = { version: spec, error: error instanceof Error ? error.message : String(error) };
    }
    const key = entry.error ? `error:${spec}` : entry.version;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ spec, ...entry });
  }
  return entries;
}

/**
 * Type-checks src/pi-extensions against the declarations of an installed version (`<prefix>/node_modules/@earendil-works`)
 * instead of the pinned ones. Returns undefined for the pinned version (`npm run typecheck` covers it).
 */
function typecheck(entry) {
  if (!entry.bin) return undefined;
  const src = path.join(REPO_ROOT, "src");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-pi-compat-tsc-"));
  const config = path.join(dir, "tsconfig.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      extends: path.join(src, "pi-extensions", "tsconfig.json"),
      compilerOptions: {
        typeRoots: [path.join(REPO_ROOT, "node_modules", "@types")],
        paths: {
          "@shared/*": [path.join(src, "shared", "*")],
          "@earendil-works/*": [path.join(path.dirname(path.dirname(entry.bin)), "@earendil-works", "*")],
        },
      },
      include: [path.join(src, "pi-extensions", "**", "*.ts"), path.join(src, "shared", "**", "*.ts")],
      exclude: [path.join(src, "pi-extensions", "**", "*.test.ts")],
    }),
  );
  const tsc = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSync(process.execPath, [tsc, "-p", config, "--pretty", "false"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  fs.rmSync(dir, { recursive: true, force: true });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  console.log(
    `\npi-compat: src/pi-extensions against the types of Pi ${entry.version}: ${result.status === 0 ? "ok" : "FAIL"}`,
  );
  if (output) console.log(output);
  return { ok: result.status === 0, errors: output.split("\n").filter((line) => line.includes("error TS")) };
}

/** Runs the e2e suite against one Pi; returns the counts from Vitest's JSON report. */
function runSuite(entry, vitestArgs) {
  const report = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pia-pi-compat-")), "vitest.json");
  const env = { ...process.env };
  if (entry.bin) env.PIA_TEST_PI_BIN = entry.bin;
  else delete env.PIA_TEST_PI_BIN;
  console.log(`\npi-compat: ── Pi ${entry.version} (${entry.source}) ──`);
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    [
      path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      "vitest.e2e.config.mts",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
      ...vitestArgs,
    ],
    { cwd: REPO_ROOT, env, stdio: "inherit" },
  );
  const seconds = Math.round((Date.now() - started) / 1000);
  const json = readJson(report);
  fs.rmSync(path.dirname(report), { recursive: true, force: true });
  const failures = json ? [] : [`no Vitest report (exit ${result.status ?? result.signal})`];
  for (const file of json?.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      if (test.status === "failed") failures.push(`${path.relative(REPO_ROOT, file.name)} > ${test.fullName}`);
    }
    if (file.status === "failed" && (file.assertionResults ?? []).length === 0) {
      failures.push(`${path.relative(REPO_ROOT, file.name)}: ${(file.message ?? "failed").split("\n")[0]}`);
    }
  }
  return {
    ok: result.status === 0,
    passed: json?.numPassedTests ?? 0,
    failed: json?.numFailedTests ?? 0,
    skipped: (json?.numPendingTests ?? 0) + (json?.numTodoTests ?? 0),
    failures,
    seconds,
  };
}

function summarize(rows) {
  const lines = [
    "| Pi | Source | Result | Passed | Failed | Skipped | Time | Types |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const row of rows) {
    if (row.error) {
      lines.push(`| ${row.spec} | — | ERROR: ${row.error.replaceAll("|", "\\|")} | | | | | |`);
      continue;
    }
    const r = row.result;
    const types = row.types === undefined ? "pinned" : row.types.ok ? "ok" : "FAIL";
    lines.push(
      `| ${row.version}${row.spec !== row.version ? ` (${row.spec})` : ""} | ${row.source} | ${r.ok ? "pass" : "FAIL"} | ${r.passed} | ${r.failed} | ${r.skipped} | ${r.seconds}s | ${types} |`,
    );
  }
  const failures = rows.flatMap((row) => [
    ...(row.result?.failures ?? []).map((name) => `- Pi ${row.version}: ${name}`),
    ...(row.types?.errors ?? []).map((line) => `- Pi ${row.version} types: ${line}`),
  ]);
  return { table: lines.join("\n"), failures };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const matrix = resolveMatrix(options.versions, options.install && !options.list);
  if (options.list) {
    // version, source and the executable for PIA_TEST_PI_BIN, tab separated (for scripts such as the nightly job).
    const pinnedBin = path.join("node_modules", ".bin", WIN ? "pi.cmd" : "pi");
    for (const entry of matrix) {
      if (entry.error) console.error(`${entry.spec}: ${entry.error}`);
      else
        console.log(
          `${entry.version}\t${entry.source}\t${entry.bin ? path.relative(REPO_ROOT, entry.bin) : pinnedBin}`,
        );
    }
    process.exitCode = matrix.some((entry) => entry.error) ? 1 : 0;
    return;
  }
  if (options.build) {
    console.log("pi-compat: building the Pi extensions (node esbuild.mjs)");
    const build = spawnSync(process.execPath, [path.join(REPO_ROOT, "esbuild.mjs")], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    if (build.status !== 0) fail("node esbuild.mjs failed");
  }
  const rows = matrix.map((entry) =>
    entry.error ? entry : { ...entry, result: runSuite(entry, options.vitestArgs), types: typecheck(entry) },
  );
  const { table, failures } = summarize(rows);
  console.log(`\npi-compat: end-to-end results per Pi version\n\n${table}`);
  if (failures.length > 0) console.log(`\nFailed tests:\n${failures.join("\n")}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const body = `## Pi compatibility (end-to-end)\n\n${table}\n${failures.length > 0 ? `\n### Failed tests\n\n${failures.join("\n")}\n` : ""}`;
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  }
  process.exitCode = rows.every((row) => row.result?.ok && row.types?.ok !== false) ? 0 : 1;
}

main();
