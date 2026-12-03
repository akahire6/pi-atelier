import { describe, expect, it } from "vitest";
import { composeLaunchEnv } from "./launchEnv";

describe("composeLaunchEnv (audit B-5)", () => {
  it("lets the host's values win and drops reserved names from MCP", () => {
    expect(
      composeLaunchEnv({
        mcp: {
          GITHUB_TOKEN: "g",
          NODE_OPTIONS: "--import=x",
          PIA_PROJECT_TRUST: "yes:remember",
          PIA_GUARD_CONFIG: "off",
        },
        web: { PIA_WEB_CONFIG: "{}" },
        guard: { PIA_GUARD_CONFIG: '{"on":true}' },
      }),
    ).toEqual({ GITHUB_TOKEN: "g", PIA_WEB_CONFIG: "{}", PIA_GUARD_CONFIG: '{"on":true}' });
  });
});
