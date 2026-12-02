// Activation in a real VS Code: the bundle loads, the log is clean, Pi is found through the (isolated) user
// settings, every contributed command exists, and the location context key matches the VS Code version.
import assert from "node:assert/strict";
import * as vscode from "vscode";
import { api, EXTENSION_ID, run, until } from "./env";

interface ContributedCommand {
  command: string;
}
interface Keybinding {
  command: string;
  when?: string;
}
interface Contributes {
  commands: ContributedCommand[];
  keybindings: Keybinding[];
  menus: Record<string, { command: string }[]>;
  views: Record<string, { id: string }[]>;
}

function contributes(): Contributes {
  const extension = vscode.extensions.getExtension(EXTENSION_ID);
  if (!extension) throw new Error(`${EXTENSION_ID} is not loaded`);
  return (extension.packageJSON as { contributes: Contributes }).contributes;
}

/** Major and minor version of the running VS Code. */
function vscodeVersion(): [number, number] {
  const match = /^(\d+)\.(\d+)/.exec(vscode.version);
  return match ? [Number(match[1]), Number(match[2])] : [0, 0];
}

export function activationSuite(): void {
  describe("activation", () => {
    it("activates and logs no errors", async () => {
      const testApi = await api();
      const logs = testApi.logs();
      assert.ok(
        logs.some((line) => /^Pi Atelier \S+ starting \(VS Code /.test(line.message)),
        "the start line is missing",
      );
      const errors = logs.filter((line) => line.level === "error").map((line) => line.message);
      assert.deepEqual(errors, []);
    });

    it("finds the Pi under test through piAtelier.pi.path from the user settings", async () => {
      const testApi = await api();
      const line = await until("the Pi detection result in the log", () =>
        testApi.logs().find((entry) => /^Pi \S+ at |^Pi was not found/.test(entry.message)),
      );
      assert.equal(line.message, `Pi ${run().piVersion} at ${run().piPath} (setting)`);
      await until("piAtelier.piFound", () => testApi.contextKeys()["piAtelier.piFound"] === true);
    });

    it("ignores machine-scoped piAtelier.pi.* values in the workspace settings", () => {
      // .vscode/settings.json of the test workspace sets piAtelier.pi.env with a marker variable.
      const config = vscode.workspace.getConfiguration("piAtelier");
      const env = config.inspect<Record<string, string>>("pi.env");
      assert.equal(env?.workspaceValue, undefined, "VS Code applied a machine-scoped value from the workspace");
      assert.equal(config.get<Record<string, string>>("pi.env")?.PIA_IT_FROM_WORKSPACE, undefined);
      assert.equal(config.get<Record<string, string>>("pi.env")?.PI_CODING_AGENT_DIR, run().agentDir);
    });

    it("registers every contributed command and the view focus commands", async () => {
      const registered = new Set(await vscode.commands.getCommands(true));
      const manifest = contributes();
      const missing = manifest.commands.map((entry) => entry.command).filter((id) => !registered.has(id));
      assert.deepEqual(missing, [], "contributed commands without a handler");
      const viewFocus = Object.values(manifest.views)
        .flat()
        .map((view) => `${view.id}.focus`);
      assert.deepEqual(
        viewFocus.filter((id) => !registered.has(id)),
        [],
      );
    });

    it("binds keys and menus only to contributed commands", () => {
      const manifest = contributes();
      const contributed = new Set(manifest.commands.map((entry) => entry.command));
      const keyCommands = manifest.keybindings.map((binding) => binding.command);
      const menuCommands = Object.values(manifest.menus)
        .flat()
        .map((item) => item.command);
      assert.deepEqual(
        [...keyCommands, ...menuCommands].filter((id) => !contributed.has(id)),
        [],
      );
    });

    it("resolves the chat location context key for this VS Code version", async () => {
      const testApi = await api();
      const [major, minor] = vscodeVersion();
      const secondarySupported = major > 1 || minor >= 106;
      const location = vscode.workspace.getConfiguration("piAtelier").get<string>("chat.preferredLocation");
      assert.equal(location, "secondary");
      assert.equal(testApi.chatInPrimary(), !secondarySupported);
      assert.equal(testApi.contextKeys()["piAtelier.chatInPrimary"], !secondarySupported);
    });
  });
}
