import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Logger } from "../ports";
import { createSecretsHandoff, isPrivateFolder, SECRETS_FILE_ENV, splitLaunchEnv } from "./secretsFile";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const TOKEN = "a".repeat(48);

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-handoff-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("handing secrets to Pi", () => {
  it("moves the token and web keys into a private one-time file and keeps the rest in the environment", async () => {
    const handoff = createSecretsHandoff({ logger: quiet, tmpRoot: root });
    const launch = await handoff.handOff({
      PIA_BRIDGE_TOKEN: TOKEN,
      PIA_BRAVE_API_KEY: "brave-secret",
      PIA_SEARXNG_URL: "http://user:pw@127.0.0.1:8888",
      PIA_WEB_CONFIG: '{"provider":"brave"}',
      PIA_GUARD_CONFIG: '{"enabled":true}',
      GITHUB_TOKEN: "mcp-variable",
    });
    const file = launch.env[SECRETS_FILE_ENV] as string;
    expect(launch.env).toEqual({
      PIA_WEB_CONFIG: '{"provider":"brave"}',
      PIA_GUARD_CONFIG: '{"enabled":true}',
      GITHUB_TOKEN: "mcp-variable",
      [SECRETS_FILE_ENV]: file,
    });
    expect(JSON.stringify(launch.env)).not.toContain(TOKEN);
    expect(JSON.stringify(launch.env)).not.toContain("brave-secret");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      v: 1,
      env: {
        PIA_BRIDGE_TOKEN: TOKEN,
        PIA_BRAVE_API_KEY: "brave-secret",
        PIA_SEARXNG_URL: "http://user:pw@127.0.0.1:8888",
      },
    });
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
    launch.dispose();
    launch.dispose();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("writes nothing when there is nothing secret, and removes its folder at shutdown", async () => {
    const handoff = createSecretsHandoff({ logger: quiet, tmpRoot: root });
    expect(await handoff.handOff({ PIA_WEB_CONFIG: "{}" })).toMatchObject({ env: { PIA_WEB_CONFIG: "{}" } });
    expect(fs.readdirSync(root)).toEqual([]);
    const a = await handoff.handOff({ PIA_BRIDGE_TOKEN: TOKEN });
    const b = await handoff.handOff({ PIA_BRIDGE_TOKEN: TOKEN });
    expect(a.env[SECRETS_FILE_ENV]).not.toBe(b.env[SECRETS_FILE_ENV]);
    expect(path.dirname(a.env[SECRETS_FILE_ENV] as string)).toBe(path.dirname(b.env[SECRETS_FILE_ENV] as string));
    handoff.disposeAll();
    expect(fs.readdirSync(root)).toEqual([]);
    // The folder is created again when needed.
    const c = await handoff.handOff({ PIA_BRIDGE_TOKEN: TOKEN });
    expect(fs.existsSync(c.env[SECRETS_FILE_ENV] as string)).toBe(true);
    handoff.disposeAll();
  });

  it.skipIf(process.platform === "win32")(
    "uses a new folder when the old one is no longer private (audit I-5)",
    async () => {
      const handoff = createSecretsHandoff({ logger: quiet, tmpRoot: root });
      const first = await handoff.handOff({ PIA_BRIDGE_TOKEN: "a".repeat(32) });
      const firstDir = path.dirname(first.env[SECRETS_FILE_ENV] ?? "");
      fs.chmodSync(firstDir, 0o777);
      const second = await handoff.handOff({ PIA_BRIDGE_TOKEN: "b".repeat(32) });
      const secondDir = path.dirname(second.env[SECRETS_FILE_ENV] ?? "");
      expect(secondDir).not.toBe(firstDir);
      expect(fs.statSync(secondDir).mode & 0o777).toBe(0o700);
      fs.chmodSync(firstDir, 0o700);
      handoff.disposeAll();
    },
  );

  it("tells a private folder by type, owner and mode", () => {
    const folder = { isDirectory: () => true, isSymbolicLink: () => false, uid: 501, mode: 0o40700 } as fs.Stats;
    expect(isPrivateFolder(folder, 501)).toBe(true);
    expect(isPrivateFolder(folder, 0)).toBe(false);
    expect(isPrivateFolder({ ...folder, mode: 0o40750 } as fs.Stats, 501)).toBe(false);
    expect(isPrivateFolder({ ...folder, isSymbolicLink: () => true } as fs.Stats, 501)).toBe(false);
    expect(isPrivateFolder(undefined, 501)).toBe(false);
    expect(isPrivateFolder({ ...folder, mode: 0o40777 } as fs.Stats, null)).toBe(true);
  });

  it("keeps MCP variables and our non-secret settings in the environment", () => {
    expect(splitLaunchEnv({ PIA_TAVILY_API_KEY: "k", BRAVE_API_KEY: "mcp", PIA_GUARD_CONFIG: "{}" })).toEqual({
      env: { BRAVE_API_KEY: "mcp", PIA_GUARD_CONFIG: "{}" },
      secrets: { PIA_TAVILY_API_KEY: "k" },
    });
  });
});
