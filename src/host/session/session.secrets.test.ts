// The bridge token and the web keys reach Pi through the one-time secrets file, never its environment (S3).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiLaunchError } from "../ports";
import { createHarness, NOW } from "./testing/harness";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

function recordingHandoff() {
  const handedOver: Record<string, string>[] = [];
  const disposed: string[] = [];
  return {
    handedOver,
    disposed,
    handOffSecrets: async (env: Record<string, string>) => {
      handedOver.push(env);
      const { PIA_BRIDGE_TOKEN: _token, PIA_BRAVE_API_KEY: _key, ...rest } = env;
      const file = `/tmp/pi-atelier-x/${handedOver.length}.json`;
      return { env: { ...rest, PIA_SECRETS_FILE: file }, dispose: () => disposed.push(file) };
    },
  };
}

describe("handing secrets to Pi", () => {
  it("launches with the file's path instead of the token and keys, and deletes the file once Pi is up", async () => {
    const h = await createHarness({ noStart: true });
    const handoff = recordingHandoff();
    h.deps.handOffSecrets = handoff.handOffSecrets;
    h.deps.getLaunchEnv = async () => ({ PIA_BRAVE_API_KEY: "brave-secret", PIA_WEB_CONFIG: "{}" });
    h.session.setVisible(true);
    await h.settle();

    expect(handoff.handedOver).toHaveLength(1);
    expect(handoff.handedOver[0]?.PIA_BRIDGE_TOKEN).toMatch(/^[0-9a-f]{48}$/);
    const launch = h.launcher.launches[0];
    expect(launch?.env).toEqual({ PIA_WEB_CONFIG: "{}", PIA_SECRETS_FILE: "/tmp/pi-atelier-x/1.json" });
    expect(handoff.disposed).toEqual(["/tmp/pi-atelier-x/1.json"]);
    expect(h.snap.link.state).toBe("ready");
  });

  it("deletes the file when Pi fails to start", async () => {
    const h = await createHarness({
      noStart: true,
      launcher: { launchError: new PiLaunchError("exited", "Pi exited during startup") },
    });
    const handoff = recordingHandoff();
    h.deps.handOffSecrets = handoff.handOffSecrets;
    h.session.setVisible(true);
    await h.settle();
    expect(h.launcher.launches).toHaveLength(1);
    expect(handoff.disposed).toEqual(["/tmp/pi-atelier-x/1.json"]);
  });
});
