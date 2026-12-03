// Entry of the live suite (`npm run test:live`, configured in .vscode-test.live.mjs).
import { devtools } from "../devtools";
import { api } from "../env";
import { report, writeReport } from "./driver";
import { liveSuite } from "./live.test";

afterEach(function () {
  const test = this.currentTest;
  if (test?.state === "failed") {
    console.log(
      `      FAILED: ${test.fullTitle()}\n${String(test.err?.stack ?? test.err?.message).replace(/^/gm, "        ")}`,
    );
  }
});

before(async () => {
  await api();
  await devtools();
});

after(async () => {
  const file = writeReport();
  for (const entry of report.scenarios) {
    const mark = entry.ok === true ? "ok  " : entry.ok === false ? "FAIL" : "skip";
    const speed = entry.tokPerSec ? ` ${entry.tokPerSec} tok/s` : "";
    console.log(`[live] ${mark} ${entry.name} ${Math.round((entry.durationMs ?? 0) / 1000)}s${speed}`);
    for (const approval of entry.approvals) console.log(`[live]        asked: ${approval.slice(0, 160)}`);
    for (const note of entry.notes) console.log(`[live]        note: ${note}`);
  }
  if (file) console.log(`[live] report: ${file}`);
  await (await devtools()).close();
});

liveSuite();
