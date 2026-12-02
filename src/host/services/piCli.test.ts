import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type PiCliCommand,
  parseListModels,
  parseListModelsLoadError,
  piListModels,
  piMcpListJson,
  piMcpLogin,
  piVersion,
  runPi,
  succeeded,
} from "./piCli";

// A stand-in `pi` that reacts to its arguments, run as `node fake.mjs …`.
const FAKE = `
const args = process.argv.slice(2);
const out = (s) => process.stdout.write(s);
if (args[0] === "--version") { out("1.0.2\\n"); process.exit(0); }
if (args[0] === "--list-models") {
  if (process.env.FAKE_BROKEN) process.stderr.write("Warning: errors loading models.json:\\nFailed to parse models.json: Unexpected token\\n");
  out("provider        model              context  max-out  thinking  images\\n");
  out("llamacpp-8080   qwen3 coder 30b    65.5K    16.4K    yes       no    \\n");
  out("mock            mock-model         32.8K    4.1K     no        yes   \\n");
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "list") { out('{"servers":[],"errors":[]}\\n'); process.exit(0); }
if (args[0] === "mcp" && args[1] === "login") { out(JSON.stringify(args)); process.exit(1); }
if (args[0] === "env") { out(process.env.PI_CODING_AGENT_DIR ?? "unset"); process.exit(0); }
if (args[0] === "sleep") { setTimeout(() => {}, 60000); }
if (args[0] === "big") { out("x".repeat(100000)); process.exit(0); }
if (args[0] === "stdin") { let s = ""; process.stdin.on("data", (d) => s += d); process.stdin.on("end", () => { out(s); process.exit(3); }); }
`;

let dir: string;
let cli: PiCliCommand;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-picli-"));
  const file = path.join(dir, "fake.mjs");
  fs.writeFileSync(file, FAKE);
  cli = { command: process.execPath, prefixArgs: [file] };
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("runPi", () => {
  it("returns code, stdout and stderr without throwing on a non-zero exit", async () => {
    const result = await runPi(cli, ["stdin"], { input: "hello" });
    expect(result).toMatchObject({ code: 3, stdout: "hello", timedOut: false });
    expect(succeeded(result)).toBe(false);
  });

  it("passes the environment it is given (and only that)", async () => {
    const result = await runPi(cli, ["env"], { env: { PATH: process.env.PATH, PI_CODING_AGENT_DIR: "/tmp/x" } });
    expect(result.stdout).toBe("/tmp/x");
    const unset = await runPi(cli, ["env"], { env: { PATH: process.env.PATH } });
    expect(unset.stdout).toBe("unset");
  });

  it("kills the process on timeout", async () => {
    const started = Date.now();
    const result = await runPi(cli, ["sleep"], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("kills the process when aborted", async () => {
    const controller = new AbortController();
    const pending = runPi(cli, ["sleep"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(result.aborted).toBe(true);
  });

  it("reports a spawn error instead of rejecting", async () => {
    const result = await runPi({ command: path.join(dir, "does-not-exist") }, ["--version"]);
    expect(result.error).toBeTruthy();
    expect(result.code).toBeNull();
  });

  it("limits the output", async () => {
    const result = await runPi(cli, ["big"], { maxOutputBytes: 1000 });
    expect(result.stdout).toHaveLength(1000);
    expect(result.truncated).toBe(true);
  });
});

describe("subcommands", () => {
  it("parses the version", async () => {
    expect((await piVersion(cli)).version).toBe("1.0.2");
  });

  it("lists models and reports a broken models.json", async () => {
    const ok = await piListModels(cli);
    expect(ok.models).toEqual([
      {
        provider: "llamacpp-8080",
        model: "qwen3 coder 30b",
        context: "65.5K",
        maxOut: "16.4K",
        thinking: true,
        images: false,
      },
      { provider: "mock", model: "mock-model", context: "32.8K", maxOut: "4.1K", thinking: false, images: true },
    ]);
    expect(ok.loadError).toBeUndefined();
    const broken = await piListModels(cli, { env: { ...process.env, FAKE_BROKEN: "1" } });
    expect(broken.loadError).toContain("Failed to parse models.json");
  });

  it("parses `mcp list --json`", async () => {
    expect((await piMcpListJson(cli)).json).toEqual({ servers: [], errors: [] });
  });

  it("passes --timeout to `mcp login` and refuses flag-like names", async () => {
    const result = await piMcpLogin(cli, "github", { timeoutSeconds: 12 });
    expect(JSON.parse(result.stdout)).toEqual(["mcp", "login", "github", "--timeout", "12"]);
    expect(result.code).toBe(1);
    const refused = await piMcpLogin(cli, "--help");
    expect(refused.error).toContain("invalid MCP server name");
  });
});

describe("parsers", () => {
  it("returns no models when Pi prints its no-models message", () => {
    expect(parseListModels("No models available. Configure a provider…\n")).toEqual([]);
  });

  it("strips ANSI colors from the warning", () => {
    expect(parseListModelsLoadError("\u001b[33mWarning: errors loading models.json:\nboom\u001b[39m\n")).toBe("boom");
    expect(parseListModelsLoadError("")).toBeUndefined();
  });

  it("reads the models.json diagnostic of Pi 1.7.0 and stops at the next diagnostic", () => {
    const y = (line: string) => `\u001b[33m${line}\u001b[39m\n`;
    const stderr =
      y("Warning: models.json error: Invalid models.json schema:") +
      y("  - providers.x.models.0.contextWindow: must be number") +
      y("") +
      y("File: /tmp/agent/models.json") +
      y("Warning: No models available. Use /login to log into a provider via OAuth or API key. See:") +
      y("  /pi/docs/providers.md");
    expect(parseListModelsLoadError(stderr)).toBe(
      "Invalid models.json schema:\n  - providers.x.models.0.contextWindow: must be number\n\nFile: /tmp/agent/models.json",
    );
    expect(parseListModelsLoadError(y("Warning: No models available."))).toBeUndefined();
  });
});
