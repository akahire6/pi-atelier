import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_DIR_ENV, agentPaths, isAgentDirOverridden, projectMcpJsonPath, resolveAgentDir } from "./agentDir";

const home = "/home/alice";

describe("resolveAgentDir", () => {
  it("defaults to ~/.pi/agent", () => {
    expect(resolveAgentDir({ env: {}, homeDir: home, platform: "linux" })).toBe("/home/alice/.pi/agent");
  });

  it("treats an empty override as unset, like Pi", () => {
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: "" }, homeDir: home, platform: "linux" })).toBe(
      "/home/alice/.pi/agent",
    );
    expect(isAgentDirOverridden({ [AGENT_DIR_ENV]: "" })).toBe(false);
  });

  it("uses an absolute override verbatim", () => {
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: "/srv/pi" }, homeDir: home, platform: "linux" })).toBe("/srv/pi");
    expect(isAgentDirOverridden({ [AGENT_DIR_ENV]: "/srv/pi" })).toBe(true);
  });

  it("expands ~ and ~/ but not ~user", () => {
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: "~" }, homeDir: home, platform: "linux" })).toBe(home);
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: "~/pi-x" }, homeDir: home, platform: "linux" })).toBe(
      "/home/alice/pi-x",
    );
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: "~bob/x" }, homeDir: home, platform: "linux", cwd: "/w" })).toBe(
      "/w/~bob/x",
    );
  });

  it("accepts file:// URLs", () => {
    const dir = path.resolve("/tmp/pi agent");
    expect(
      resolveAgentDir({ env: { [AGENT_DIR_ENV]: pathToFileURL(dir).href }, homeDir: home, platform: process.platform }),
    ).toBe(dir);
  });

  it("does not trim (Pi does not)", () => {
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: " /x" }, homeDir: home, platform: "linux", cwd: "/w" })).toBe(
      "/w/ /x",
    );
  });

  it("resolves a relative override against cwd", () => {
    expect(resolveAgentDir({ env: { [AGENT_DIR_ENV]: "agent" }, homeDir: home, platform: "linux", cwd: "/w" })).toBe(
      "/w/agent",
    );
  });

  it("converts MSYS drive paths on Windows", () => {
    expect(
      resolveAgentDir({ env: { [AGENT_DIR_ENV]: "/c/Users/a/pi" }, homeDir: "C:\\Users\\a", platform: "win32" }),
    ).toBe("C:\\Users\\a\\pi");
    expect(resolveAgentDir({ env: {}, homeDir: "C:\\Users\\a", platform: "win32" })).toBe("C:\\Users\\a\\.pi\\agent");
  });
});

describe("agentPaths", () => {
  it("lists the files Pi reads", () => {
    const paths = agentPaths("/a");
    expect(paths).toMatchObject({
      modelsJson: "/a/models.json",
      settingsJson: "/a/settings.json",
      mcpJson: "/a/mcp.json",
      authJson: "/a/auth.json",
      mcpAuthJson: "/a/mcp-auth.json",
      trustJson: "/a/trust.json",
      sessionsDir: "/a/sessions",
    });
    expect(projectMcpJsonPath("/w")).toBe(path.join("/w", ".pi", "mcp.json"));
  });
});
