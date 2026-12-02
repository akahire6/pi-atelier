import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebToolError } from "./errors";
import { runExtractionWorker } from "./extractor";
import { EXTRACT_JOB_MARKER } from "./extractProtocol";

// Stand-in worker scripts (the real one is the built web-extract.mjs, covered by test/e2e/web.test.ts).
let dir: string;
const script = (name: string, source: string): URL => {
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, source);
  return pathToFileURL(file);
};

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-extract-worker-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("runExtractionWorker", () => {
  it("returns the worker's reply and gets the job in workerData", async () => {
    const echo = script(
      "echo",
      `import { parentPort, workerData } from "node:worker_threads";
       console.log("noise on stdout must not reach the parent's stdout");
       parentPort.postMessage(workerData.marker === ${JSON.stringify(EXTRACT_JOB_MARKER)}
         ? { ok: true, title: "T", markdown: workerData.html.toUpperCase() + " " + workerData.url }
         : { ok: false, message: "bad job" });`,
    );
    await expect(runExtractionWorker(echo, "<p>hi</p>", "https://e.test/")).resolves.toEqual({
      title: "T",
      markdown: "<P>HI</P> https://e.test/",
    });
  });

  it("terminates a worker that runs past the time limit", async () => {
    const spin = script("spin", "for (;;) {}");
    const started = Date.now();
    const error = await runExtractionWorker(spin, "", "https://e.test/", { timeoutMs: 300 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebToolError);
    expect((error as WebToolError).code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("terminates the worker when the call is aborted", async () => {
    const spin = script("spin2", "for (;;) {}");
    const controller = new AbortController();
    const pending = runExtractionWorker(spin, "", "https://e.test/", { signal: controller.signal, timeoutMs: 60_000 });
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const aborted = new AbortController();
    aborted.abort();
    await expect(runExtractionWorker(spin, "", "https://e.test/", { signal: aborted.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("reports a failing worker as an error", async () => {
    await expect(runExtractionWorker(script("boom", "throw new Error('boom');"), "", "u")).rejects.toThrow(/boom/);
    await expect(
      runExtractionWorker(
        script(
          "refuse",
          `import { parentPort } from "node:worker_threads"; parentPort.postMessage({ ok: false, message: "nope" });`,
        ),
        "",
        "u",
      ),
    ).rejects.toThrow("could not extract the page text: nope");
    await expect(runExtractionWorker(script("quiet", "process.exit(3);"), "", "u")).rejects.toThrow(/exit code 3/);
  });
});
