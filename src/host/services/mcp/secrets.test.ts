// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests are about "${...}" references in config files
import { describe, expect, it } from "vitest";
import type { McpSecretStore } from "./ports";
import {
  buildLaunchEnv,
  isStorableVariableName,
  isValidVariableName,
  keychainCommand,
  literalValueKeys,
  missingVariables,
  referencedVariables,
  resolveSecretChoice,
  suggestVariableName,
  unescapeLiteralFromPi,
} from "./secrets";

function memoryStore(values: Record<string, string>): McpSecretStore {
  const data = new Map(Object.entries(values));
  return {
    get: async (name) => data.get(name),
    set: async (name, value) => void data.set(name, value),
    delete: async (name) => void data.delete(name),
    names: () => [...data.keys()],
  };
}

describe("resolveSecretChoice", () => {
  it("SecretStorage: writes a reference and stores the value", () => {
    expect(resolveSecretChoice({ kind: "secret-storage", variable: "BRAVE_API_KEY", value: "k$1" })).toEqual({
      written: "${BRAVE_API_KEY}",
      store: { variable: "BRAVE_API_KEY", value: "k$1" },
      literalWarning: false,
    });
  });

  it("command: one leading !, nothing stored", () => {
    expect(resolveSecretChoice({ kind: "command", command: "security find-generic-password -s x -w" })).toEqual({
      written: "!security find-generic-password -s x -w",
      literalWarning: false,
    });
    expect(resolveSecretChoice({ kind: "command", command: "!op read x" }).written).toBe("!op read x");
  });

  it("reference only, and literals escaped for Pi with a warning", () => {
    expect(resolveSecretChoice({ kind: "env-reference", variable: "TOKEN" }).written).toBe("${TOKEN}");
    const literal = resolveSecretChoice({ kind: "literal", value: "!a$b" });
    expect(literal).toEqual({ written: "$!a$$b", literalWarning: true });
    expect(unescapeLiteralFromPi(literal.written)).toBe("!a$b");
    expect(unescapeLiteralFromPi("$$$$x")).toBe("$$x");
  });

  it("builds Authorization header values", () => {
    expect(resolveSecretChoice({ kind: "secret-storage", variable: "T", value: "v" }, { bearer: true }).written).toBe(
      "Bearer ${T}",
    );
    expect(resolveSecretChoice({ kind: "env-reference", variable: "T" }, { bearer: true }).written).toBe("Bearer ${T}");
    expect(resolveSecretChoice({ kind: "command", command: "gh auth token" }, { bearer: true }).written).toBe(
      `!printf 'Bearer %s' "$(gh auth token)"`,
    );
    expect(resolveSecretChoice({ kind: "literal", value: "abc" }, { bearer: true }).written).toBe("Bearer abc");
  });

  it("quotes Keychain item names that need it", () => {
    expect(keychainCommand("pi-atelier.BRAVE_API_KEY")).toBe(
      "!security find-generic-password -s pi-atelier.BRAVE_API_KEY -w",
    );
    expect(keychainCommand("my key", "me")).toBe("!security find-generic-password -s 'my key' -a me -w");
  });

  it("suggests variable names", () => {
    expect(suggestVariableName("brave", "BRAVE_API_KEY")).toBe("BRAVE_BRAVE_API_KEY");
    expect(suggestVariableName("my-server", "api key")).toBe("MY_SERVER_API_KEY");
  });
});

describe("variables that would change how Pi runs (audit B-5)", () => {
  it("an imported key never becomes the variable name on its own", () => {
    expect(suggestVariableName("docs", "NODE_OPTIONS")).toBe("DOCS_NODE_OPTIONS");
    expect(suggestVariableName("docs", "PIA_PROJECT_TRUST")).toBe("DOCS_PIA_PROJECT_TRUST");
    // The server name is chosen by the file too: `LD` + `PRELOAD` must not make LD_PRELOAD.
    expect(suggestVariableName("LD", "PRELOAD")).toBe("MCP_LD_PRELOAD");
    expect(suggestVariableName("node", "options")).toBe("MCP_NODE_OPTIONS");
    expect(suggestVariableName("docs", "token", (n) => n === "DOCS_TOKEN")).toBe("MCP_DOCS_TOKEN_2");
    expect(isStorableVariableName("NODE_OPTIONS")).toBe(false);
    expect(isStorableVariableName("PIA_PROJECT_TRUST")).toBe(false);
    expect(isStorableVariableName("GITHUB_TOKEN")).toBe(true);
    expect(isValidVariableName("PATH")).toBe(true); // still a valid env key for an MCP server process
  });

  it("stored variables with a reserved name never reach Pi's environment", async () => {
    const store = memoryStore({
      NODE_OPTIONS: "--import=x",
      PIA_PROJECT_TRUST: "yes:remember",
      LD_PRELOAD: "/x.so",
      TOKEN: "t",
    });
    const env = await buildLaunchEnv(store, [
      {
        config: {
          url: "https://x/mcp",
          headers: { A: "${NODE_OPTIONS}", B: "${PIA_PROJECT_TRUST}", C: "${LD_PRELOAD}", D: "${TOKEN}" },
        },
      },
    ]);
    expect(env).toEqual({ TOKEN: "t" });
  });
});

describe("variables in configurations", () => {
  const config = {
    url: "https://x/mcp",
    headers: { Authorization: "Bearer ${TOKEN}", "X-Other": "$OTHER-${TOKEN}", "X-Lit": "plain", "X-Cmd": "!cmd" },
    oauth: { clientSecret: "${SECRET}" },
  };

  it("finds references, literals and missing variables", () => {
    expect(referencedVariables(config)).toEqual(["TOKEN", "OTHER", "SECRET"]);
    expect(literalValueKeys(config)).toEqual({ env: [], headers: ["X-Lit"] });
    expect(missingVariables(config, (name) => name === "TOKEN")).toEqual(["OTHER", "SECRET"]);
  });

  it("injects only stored variables that enabled servers refer to", async () => {
    const store = memoryStore({ TOKEN: "t", UNUSED: "u", DISABLED_ONLY: "d" });
    const env = await buildLaunchEnv(store, [
      { config },
      { config: { command: "x", env: { A: "${DISABLED_ONLY}" }, enabled: false } },
    ]);
    expect(env).toEqual({ TOKEN: "t" });
  });
});
