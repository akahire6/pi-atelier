// Security audit 2026-12-03, B-15: the output of a `pi` command that reports line by line had no limit.
import { describe, expect, it } from "vitest";
import { MAX_OUTPUT_CHARS, spawnWithLines } from "./io";

describe("spawnWithLines", () => {
  it("keeps at most MAX_OUTPUT_CHARS of each stream, the end included", async () => {
    const script = `const chunk = "x".repeat(65536) + "\\n"; for (let k = 0; k < 48; k++) process.stdout.write(chunk); process.stdout.write("THE-END\\n");`;
    let lines = 0;
    const result = await spawnWithLines({ command: process.execPath, prefixArgs: ["-e", script] }, [], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 20_000,
      onLine: () => {
        lines += 1;
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
    expect(result.stdout).toContain("THE-END");
    expect(lines).toBe(49);
  });
});
