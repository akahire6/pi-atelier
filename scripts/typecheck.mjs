// Type-checks every TypeScript project and reports all failures (does not stop at the first).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const projects = [
  "src/shared/tsconfig.json",
  "src/host/tsconfig.json",
  "src/pi-extensions/tsconfig.json",
  "src/webview/tsconfig.json",
  "test/tsconfig.json",
  "test/integration/tsconfig.json",
];

const only = process.argv.slice(2);
const tsc = path.join(root, "node_modules/.bin/tsc");
let failed = 0;
for (const project of projects) {
  if (only.length > 0 && !only.some((o) => project.includes(o))) continue;
  const res = spawnSync(tsc, ["-p", project, "--pretty", "false"], { cwd: root, encoding: "utf8" });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
  if (res.status === 0) {
    console.log(`ok   ${project}`);
  } else {
    failed++;
    console.log(`FAIL ${project}`);
    if (out) console.log(out);
  }
}
process.exit(failed === 0 ? 0 : 1);
