import { describe, expect, it } from "vitest";
import { GUARD_CONFIG_ENV, guardLaunchEnv, readGuardSettings } from "./guardEnv";

describe("guard launch environment", () => {
  it("encodes the settings for PIA_GUARD_CONFIG", () => {
    expect(guardLaunchEnv({ enabled: true, capTokens: 0 }, "/storage/tool-output")).toEqual({
      [GUARD_CONFIG_ENV]: '{"enabled":true,"outputDir":"/storage/tool-output"}',
    });
    expect(JSON.parse(guardLaunchEnv({ enabled: false, capTokens: 2500.7 })[GUARD_CONFIG_ENV] as string)).toEqual({
      enabled: false,
      capTokens: 2500,
    });
  });

  it("reads the settings with defaults", () => {
    expect(readGuardSettings(() => undefined)).toEqual({ enabled: true, capTokens: 0 });
    const values: Record<string, unknown> = { "guard.enabled": false, "guard.capTokens": -5 };
    expect(readGuardSettings((key) => values[key])).toEqual({ enabled: false, capTokens: 0 });
  });
});
