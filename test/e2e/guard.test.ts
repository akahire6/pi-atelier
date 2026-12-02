// End to end: the REAL Pi with the built guard extension (dist/pi-extensions/guard.mjs) and the mock model.
// A large `read` result reaches the model cut to the context-window cap, with the visible marker, and the
// full text is in the 0600 file the marker names. Needs `node esbuild.mjs` first.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TRUNCATION_MARKER_PREFIX } from "../../src/shared/budget";
import { type MockOpenAIServer, startMockOpenAIServer, text, toolCall, toolResults } from "../mocks/openai-server";
import { builtExtension, PiHarness } from "../mocks/pi-harness";

// ~27 KB in 1800 lines: below Pi's own read limits (2000 lines / 50 KB), far above the guard's cap.
const BIG = Array.from({ length: 1800 }, (_, i) => `line ${i + 1}: abcdef`).join("\n");

let server: MockOpenAIServer;
let pi: PiHarness | undefined;
let outputDir: string;

beforeEach(async () => {
  server = await startMockOpenAIServer();
  outputDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-guard-e2e-")));
});

afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await server.close();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

function start(config: Record<string, unknown>) {
  return PiHarness.start({
    baseUrl: server.baseUrl,
    model: { contextWindow: 8192, maxTokens: 2048 },
    files: { "big.txt": `${BIG}\n` },
    extensions: [builtExtension("guard")],
    env: { PIA_GUARD_CONFIG: JSON.stringify({ enabled: true, outputDir, ...config }) },
  });
}

describe("guard extension in the real Pi", () => {
  it("caps a large read for an 8k model; model and user see the same marker; the full text is on disk", async () => {
    server.enqueue([toolCall("read", { path: "big.txt" })], (request) => [
      text(`Got ${toolResults(request)[0]?.text.length ?? 0} characters`),
    ]);
    pi = await start({});
    const outcome = await pi.promptAndSettle("Read big.txt");

    // What reached the model.
    const seen = toolResults(server.requests[1] as NonNullable<(typeof server.requests)[number]>)[0]?.text ?? "";
    expect(seen.startsWith("line 1: ")).toBe(true);
    expect(seen).not.toContain("line 1800:");
    const marker = /\[truncated by pi-atelier: ~(\d+)\/~(\d+) tokens\. Full: (.+)\]/.exec(seen);
    expect(marker).not.toBeNull();
    const [, kept, total, fullPath] = marker as RegExpExecArray;
    // toolOutputCapTokens(8192) = 1000.
    expect(Number(kept)).toBeLessThanOrEqual(1000);
    expect(Number(total)).toBeGreaterThan(5000);

    // The full output is in a private file inside the configured folder.
    expect(path.dirname(fullPath as string)).toBe(outputDir);
    const saved = fs.readFileSync(fullPath as string, "utf8");
    expect(saved).toContain("line 1800:");
    if (process.platform !== "win32") expect(fs.statSync(fullPath as string).mode & 0o777).toBe(0o600);

    // What the user sees (the tool_execution_end event) carries exactly the same text.
    const end = outcome.records.find((record) => record.type === "tool_execution_end") as
      | { result?: { content?: { type: string; text?: string }[] } }
      | undefined;
    expect(end?.result?.content?.[0]?.text).toBe(seen);
    expect(outcome.text).toContain("Got ");
  });

  it("does nothing when disabled, and the config never reaches the tools' environment", async () => {
    server.enqueue([toolCall("bash", { command: "env" })], [toolCall("read", { path: "big.txt" })], [text("done")]);
    pi = await start({ enabled: false });
    await pi.promptAndSettle("Show env, then read big.txt");
    const envOut = toolResults(server.requests[1] as NonNullable<(typeof server.requests)[number]>).at(-1)?.text ?? "";
    expect(envOut).not.toContain("PIA_GUARD_CONFIG");
    const readOut = toolResults(server.requests[2] as NonNullable<(typeof server.requests)[number]>).at(-1)?.text ?? "";
    expect(readOut).not.toContain(TRUNCATION_MARKER_PREFIX);
    expect(readOut).toContain("line 1800:");
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });
});
