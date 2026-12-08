import { DEFAULT_UI_CONFIG } from "@shared/protocol/messages";
import { describe, expect, it } from "vitest";
import {
  type ConfigGet,
  chatInPrimary,
  diffUiConfig,
  parsePref,
  readPiSettings,
  readPreferredLocation,
  readSessionConfig,
  readUiConfig,
  supportsSecondarySidebar,
} from "./settingsMap";

const from =
  (values: Record<string, unknown>): ConfigGet =>
  (key) =>
    values[key];

describe("readUiConfig", () => {
  it("uses the defaults when nothing is set", () => {
    expect(readUiConfig(from({}))).toEqual(DEFAULT_UI_CONFIG);
  });

  it("maps every chat, local and context setting", () => {
    expect(
      readUiConfig(
        from({
          "chat.density": "verbose",
          "chat.thinking": "expanded",
          "chat.sendKey": "modEnter",
          "chat.enterWhileStreaming": "followUp",
          "chat.pinPrompt": false,
          "chat.renderMath": false,
          "chat.renderMermaid": "onClick",
          "chat.maxContentWidth": 960,
          "chat.showTimestamps": true,
          "local.showPerf": false,
          "context.meterThreshold": 50,
        }),
      ),
    ).toEqual({
      density: "verbose",
      thinking: "expanded",
      sendKey: "modEnter",
      enterWhileStreaming: "followUp",
      pinPrompt: false,
      renderMath: false,
      // Not a declared setting: a value in settings.json changes nothing.
      renderMermaid: "off",
      maxContentWidth: 960,
      showTimestamps: true,
      showPerf: false,
      meterThreshold: 50,
    });
  });

  it("falls back on invalid values and clamps numbers", () => {
    const config = readUiConfig(
      from({
        "chat.density": "loud",
        "chat.sendKey": 1,
        "chat.pinPrompt": "yes",
        "chat.maxContentWidth": -5,
        "context.meterThreshold": 250.4,
      }),
    );
    expect(config.density).toBe("standard");
    expect(config.sendKey).toBe("enter");
    expect(config.pinPrompt).toBe(true);
    expect(config.maxContentWidth).toBe(0);
    expect(config.meterThreshold).toBe(100);
    expect(readUiConfig(from({ "context.meterThreshold": Number.NaN })).meterThreshold).toBe(0);
  });
});

describe("readPiSettings", () => {
  it("reads path, arguments and environment", () => {
    expect(
      readPiSettings(
        from({ "pi.path": "  /opt/pi/bin/pi ", "pi.extraArgs": ["--provider", "local"], "pi.env": { A: "1" } }),
      ),
    ).toEqual({ path: "/opt/pi/bin/pi", extraArgs: ["--provider", "local"], env: { A: "1" } });
  });

  it("drops values of the wrong type and invalid variable names", () => {
    expect(
      readPiSettings(
        from({ "pi.path": 3, "pi.extraArgs": ["ok", 1, null], "pi.env": { GOOD: "x", BAD: 2, "1X": "y", "A=B": "z" } }),
      ),
    ).toEqual({ path: "", extraArgs: ["ok"], env: { GOOD: "x" } });
    expect(readPiSettings(from({ "pi.extraArgs": "--x", "pi.env": ["A"] }))).toEqual({
      path: "",
      extraArgs: [],
      env: {},
    });
  });
});

describe("readSessionConfig", () => {
  const workspace = from({ "approval.defaultMode": "auto", "approval.notifyWhenHidden": false });
  const user = from({ "approval.defaultMode": "acceptEdits" });

  it("reads the effective values in a trusted workspace", () => {
    expect(readSessionConfig(workspace, user, true)).toEqual({
      defaultMode: "auto",
      notifyWhenHidden: false,
      enterWhileStreaming: "steer",
      checkpointsEnabled: true,
      autoAllowReadOnlyShell: true,
      autoApproveWebSearch: false,
      webLocalFetch: "never",
      webAllowedDomains: [],
    });
    expect(
      readSessionConfig(from({ "chat.enterWhileStreaming": "followUp", "checkpoints.enabled": false }), user, true),
    ).toMatchObject({ enterWhileStreaming: "followUp", checkpointsEnabled: false });
  });

  it("reads checkpoints from user settings only in an untrusted workspace", () => {
    const off = from({ "checkpoints.enabled": false });
    expect(readSessionConfig(off, from({}), false).checkpointsEnabled).toBe(true);
    expect(readSessionConfig(off, off, false).checkpointsEnabled).toBe(false);
  });

  it("reads autoApproveWebSearch (default off) from user settings only (security audit A-14)", () => {
    const on = from({ "approval.autoApproveWebSearch": true });
    expect(readSessionConfig(on, from({}), true).autoApproveWebSearch).toBe(true);
    expect(readSessionConfig(from({}), from({}), true).autoApproveWebSearch).toBe(false);
  });

  it("reads autoAllowReadOnlyShell (default on) like the mode: user settings only when untrusted", () => {
    const off = from({ "approval.autoAllowReadOnlyShell": false });
    expect(readSessionConfig(off, from({}), true).autoAllowReadOnlyShell).toBe(false);
    expect(readSessionConfig(off, from({}), false).autoAllowReadOnlyShell).toBe(true);
    expect(readSessionConfig(off, off, false).autoAllowReadOnlyShell).toBe(false);
    expect(
      readSessionConfig(from({ "approval.autoAllowReadOnlyShell": "no" }), from({}), true).autoAllowReadOnlyShell,
    ).toBe(true);
  });

  it("ignores workspace values and allows only ask and plan in an untrusted workspace", () => {
    expect(readSessionConfig(workspace, user, false).defaultMode).toBe("ask");
    expect(readSessionConfig(workspace, from({ "approval.defaultMode": "plan" }), false).defaultMode).toBe("plan");
    expect(readSessionConfig(from({ "approval.defaultMode": "plan" }), from({}), false).defaultMode).toBe("ask");
  });

  it("defaults to ask and notifying", () => {
    expect(readSessionConfig(from({}), from({}), true)).toEqual({
      defaultMode: "ask",
      notifyWhenHidden: true,
      enterWhileStreaming: "steer",
      checkpointsEnabled: true,
      autoAllowReadOnlyShell: true,
      autoApproveWebSearch: false,
      webLocalFetch: "never",
      webAllowedDomains: [],
    });
    expect(readSessionConfig(from({ "chat.enterWhileStreaming": "later" }), from({}), true).enterWhileStreaming).toBe(
      "steer",
    );
    expect(readSessionConfig(from({ "approval.defaultMode": "yolo" }), from({}), true).defaultMode).toBe("ask");
  });
});

describe("chat location", () => {
  it("reads the preferred location", () => {
    expect(readPreferredLocation(from({}))).toBe("secondary");
    expect(readPreferredLocation(from({ "chat.preferredLocation": "editor" }))).toBe("editor");
    expect(readPreferredLocation(from({ "chat.preferredLocation": "left" }))).toBe("secondary");
  });

  it("knows which VS Code versions have a secondary side bar target", () => {
    expect(supportsSecondarySidebar("1.100.3")).toBe(false);
    expect(supportsSecondarySidebar("1.105.9")).toBe(false);
    expect(supportsSecondarySidebar("1.106.0")).toBe(true);
    expect(supportsSecondarySidebar("1.107.0-insider")).toBe(true);
    expect(supportsSecondarySidebar("2.0.0")).toBe(true);
    expect(supportsSecondarySidebar("garbage")).toBe(false);
  });

  it("puts the chat in the primary side bar on old versions or when preferred", () => {
    expect(chatInPrimary("1.104.0", "secondary")).toBe(true);
    expect(chatInPrimary("1.106.0", "secondary")).toBe(false);
    expect(chatInPrimary("1.106.0", "editor")).toBe(false);
    expect(chatInPrimary("1.106.0", "primary")).toBe(true);
  });
});

describe("diffUiConfig and parsePref", () => {
  it("returns only changed fields", () => {
    expect(diffUiConfig(DEFAULT_UI_CONFIG, DEFAULT_UI_CONFIG)).toEqual({});
    expect(diffUiConfig(DEFAULT_UI_CONFIG, { ...DEFAULT_UI_CONFIG, density: "focus", maxContentWidth: 800 })).toEqual({
      density: "focus",
      maxContentWidth: 800,
    });
  });

  it("validates preferences sent by the webview", () => {
    expect(parsePref("density", "focus")).toEqual({ configKey: "chat.density", value: "focus" });
    expect(parsePref("thinking", "preview")).toEqual({ configKey: "chat.thinking", value: "preview" });
    expect(parsePref("density", "huge")).toBeNull();
    expect(parsePref("thinking", "focus")).toBeNull();
  });
});
