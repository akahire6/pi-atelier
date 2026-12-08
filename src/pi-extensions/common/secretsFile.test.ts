import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readWebEnvironment } from "../web/env";
import { isPrivateEntry, loadSecretsFile, parseSecretsFile, SECRETS_FILE_ENV, takeHandedOver } from "./secretsFile";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-secrets-file-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function secretsFile(env: Record<string, unknown>): string {
  const file = path.join(dir, "s.json");
  fs.writeFileSync(file, JSON.stringify({ v: 1, env }), { mode: 0o600 });
  return file;
}

describe("the host's secrets file", () => {
  it("is read once, deleted, and its variable removed; each extension takes its own names", () => {
    const file = secretsFile({ PIA_BRIDGE_TOKEN: "t".repeat(32), PIA_BRAVE_API_KEY: "brave-secret" });
    const env: Record<string, string | undefined> = { [SECRETS_FILE_ENV]: file, PATH: "/usr/bin" };
    const slot = {};
    expect(takeHandedOver(["PIA_BRIDGE_TOKEN"], env, slot)).toEqual({ PIA_BRIDGE_TOKEN: "t".repeat(32) });
    expect(fs.existsSync(file)).toBe(false);
    expect(env).toEqual({ PATH: "/usr/bin" });
    // A second extension loaded later in the same process still gets its values; taken values are gone.
    expect(takeHandedOver(["PIA_BRAVE_API_KEY", "PIA_BRIDGE_TOKEN"], env, slot)).toEqual({
      PIA_BRAVE_API_KEY: "brave-secret",
    });
    expect(takeHandedOver(["PIA_BRAVE_API_KEY"], env, slot)).toEqual({});
    // Nothing is visible on the slot object.
    expect(Object.keys(slot)).toEqual([]);
    expect(JSON.stringify(slot)).toBe("{}");
  });

  it("accepts only PIA_* names with string values in a version 1 file", () => {
    expect(parseSecretsFile('{"v":1,"env":{"PIA_A":"x","PATH":"/evil","PIA_B":1,"pia_c":"y"}}')).toEqual({
      PIA_A: "x",
    });
    expect(parseSecretsFile('{"v":2,"env":{"PIA_A":"x"}}')).toEqual({});
    expect(parseSecretsFile("not json")).toEqual({});
  });

  it("ignores a missing file (a reload, or the host already deleted it)", () => {
    const env: Record<string, string | undefined> = { [SECRETS_FILE_ENV]: path.join(dir, "gone.json") };
    const slot = {};
    loadSecretsFile(env, slot);
    expect(env[SECRETS_FILE_ENV]).toBeUndefined();
    expect(takeHandedOver(["PIA_BRIDGE_TOKEN"], env, slot)).toEqual({});
  });

  it("feeds the web extension: keys from the file win over the environment and nothing is left behind", () => {
    const file = secretsFile({ PIA_EXA_API_KEY: "from-file", PIA_SEARXNG_URL: "http://127.0.0.1:8888/" });
    const env: Record<string, string | undefined> = {
      [SECRETS_FILE_ENV]: file,
      PIA_EXA_API_KEY: "from-env",
      PIA_WEB_CONFIG: JSON.stringify({ provider: "exa" }),
    };
    const slot = {};
    const web = readWebEnvironment(env, slot);
    expect(web.keys.exa).toBe("from-file");
    expect(web.searxngUrl).toBe("http://127.0.0.1:8888");
    expect(web.config.provider).toBe("exa");
    expect(env).toEqual({});
    expect(fs.existsSync(file)).toBe(false);
    // A reload (module imported again) keeps the values.
    expect(readWebEnvironment(env, slot)).toBe(web);
  });

  it.skipIf(process.platform === "win32")(
    "is ignored unless the file and its folder are this user's and private (audit I-5)",
    () => {
      const take = (file: string) => takeHandedOver(["PIA_BRIDGE_TOKEN"], { [SECRETS_FILE_ENV]: file }, {});
      const open = secretsFile({ PIA_BRIDGE_TOKEN: "x" });
      fs.chmodSync(open, 0o644);
      expect(take(open)).toEqual({});
      const inOpenFolder = secretsFile({ PIA_BRIDGE_TOKEN: "x" });
      fs.chmodSync(dir, 0o755);
      expect(take(inOpenFolder)).toEqual({});
      fs.chmodSync(dir, 0o700);
      const target = path.join(dir, "target.json");
      fs.writeFileSync(target, JSON.stringify({ v: 1, env: { PIA_BRIDGE_TOKEN: "x" } }), { mode: 0o600 });
      const link = path.join(dir, "link.json");
      fs.symlinkSync(target, link);
      expect(take(link)).toEqual({});
      // The same file through no link, private: read.
      expect(take(target)).toEqual({ PIA_BRIDGE_TOKEN: "x" });
    },
  );

  it("checks owner and mode bits only where they mean something", () => {
    const stat = { uid: 501, mode: 0o100600 } as fs.Stats;
    expect(isPrivateEntry(stat, 501)).toBe(true);
    expect(isPrivateEntry(stat, 502)).toBe(false);
    expect(isPrivateEntry({ uid: 501, mode: 0o100640 } as fs.Stats, 501)).toBe(false);
    expect(isPrivateEntry({ uid: 0, mode: 0o100666 } as fs.Stats, null)).toBe(true);
  });
});
