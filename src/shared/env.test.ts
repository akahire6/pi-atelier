import { describe, expect, it } from "vitest";
import { isReservedEnvName, storableEnvName } from "./env";

describe("reserved environment variable names (audit B-5)", () => {
  it("covers what changes how Pi, Node, the shell, git or the loader run, and Pi Atelier's own names", () => {
    for (const name of [
      "NODE_OPTIONS",
      "node_options",
      "PIA_PROJECT_TRUST",
      "PIA_BRIDGE_TOKEN",
      "PI_CODING_AGENT_DIR",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "BASH_ENV",
      "ENV",
      "PATH",
      "Path",
      "HOME",
      "GIT_CONFIG_COUNT",
      "GIT_SSH_COMMAND",
      "PYTHONSTARTUP",
      "ELECTRON_RUN_AS_NODE",
      "VSCODE_IPC_HOOK",
      "NPM_CONFIG_SCRIPT_SHELL",
      "PERL5OPT",
    ]) {
      expect({ name, reserved: isReservedEnvName(name) }).toEqual({ name, reserved: true });
    }
    for (const name of ["GITHUB_TOKEN", "BRAVE_API_KEY", "DOCS_NODE_OPTIONS", "MCP_NODE_OPTIONS", "API_KEY", "PIANO"]) {
      expect({ name, reserved: isReservedEnvName(name) }).toEqual({ name, reserved: false });
    }
  });

  it("prefixes a reserved name so that it can be stored", () => {
    expect(storableEnvName("NODE_OPTIONS")).toBe("MCP_NODE_OPTIONS");
    expect(storableEnvName("GITHUB_TOKEN")).toBe("GITHUB_TOKEN");
    expect(isReservedEnvName(storableEnvName("PIA_PROJECT_TRUST"))).toBe(false);
  });
});
