import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SECRETS_FILE_ENV } from "../common/secretsFile";
import { bridgeState, readEnvironment, resetBridgeStateForTests } from "./state";

const TOKEN = "file-token-0123456789abcdef";

afterEach(() => resetBridgeStateForTests());

describe("the bridge token from the host's secrets file", () => {
  it("is read at load, the file deleted, and nothing left in the environment", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-bridge-secrets-"));
    try {
      const file = path.join(dir, "s.json");
      // Private, as the host writes it (a file others could change is ignored).
      fs.writeFileSync(file, JSON.stringify({ v: 1, env: { PIA_BRIDGE_TOKEN: TOKEN, PIA_PROJECT_TRUST: "yes" } }), {
        mode: 0o600,
      });
      const env: Record<string, string | undefined> = { [SECRETS_FILE_ENV]: file };
      const state = bridgeState(env);
      expect(state).toMatchObject({ token: TOKEN, trust: "yes" });
      expect(state.tokenProblem).toBeUndefined();
      expect(env).toEqual({});
      expect(fs.existsSync(file)).toBe(false);
      // A reload finds the same state.
      expect(bridgeState({})).toBe(state);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers the file over the environment and still scrubs the environment", () => {
    const env: Record<string, string | undefined> = { PIA_BRIDGE_TOKEN: "env-token-0123456789abcdef" };
    expect(readEnvironment(env, { PIA_BRIDGE_TOKEN: TOKEN })).toMatchObject({ token: TOKEN });
    expect(env).toEqual({});
  });
});
