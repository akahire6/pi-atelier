// Settings readers: VS Code configuration (`piAtelier.*`) mapped to typed values by ./webview/settingsMap.
// Thin adapter; the mapping and its validation are tested there.

import { NS } from "@shared/identity";
import type { UiPrefKey } from "@shared/protocol/intents";
import type { UiConfig } from "@shared/protocol/messages";
import * as vscode from "vscode";
import type { PiSettings, SessionConfig } from "./ports";
import {
  type ChatLocationPref,
  CONFIG_KEYS,
  type ConfigGet,
  parsePref,
  readPiSettings,
  readPreferredLocation,
  readSessionConfig,
  readUiConfig,
  UI_CONFIG_SECTIONS,
} from "./webview/settingsMap";

export interface ConfigReaders {
  pi(): PiSettings;
  session(): SessionConfig;
  ui(): UiConfig;
  preferredLocation(): ChatLocationPref;
}

function section(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(NS);
}

const get: ConfigGet = (key) => section().get<unknown>(key);

/** User-level value only: workspace and folder settings are ignored (used in untrusted workspaces). */
const getUserOnly: ConfigGet = (key) => {
  const inspected = section().inspect<unknown>(key);
  return inspected?.globalValue ?? inspected?.defaultValue;
};

export function createConfigReaders(): ConfigReaders {
  return {
    pi: () => readPiSettings(get),
    // `approval.defaultMode`, `approval.autoAllowReadOnlyShell`, `approval.autoApproveWebSearch`, `checkpoints.enabled` and `guard.*` are declared with `"scope": "application"`
    // (contrib/chat.json, contrib/models.json): VS Code takes them from user settings only, so a repository's
    // .vscode/settings.json cannot switch a trusted workspace to `auto` or turn checkpoints or the guard off.
    session: () => readSessionConfig(get, getUserOnly, vscode.workspace.isTrusted),
    ui: () => readUiConfig(get),
    preferredLocation: () => readPreferredLocation(get),
  };
}

export interface ConfigChange {
  pi: boolean;
  ui: boolean;
  location: boolean;
  /** `piAtelier.guard.*`: read by the guard when Pi starts. */
  guard: boolean;
}

/** Calls `listener` when a `piAtelier.*` setting changes, with the areas affected. */
export function onDidChangeConfig(listener: (change: ConfigChange) => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration(NS)) return;
    listener({
      pi: event.affectsConfiguration(`${NS}.pi`),
      ui: UI_CONFIG_SECTIONS.some((name) => event.affectsConfiguration(name)),
      location: event.affectsConfiguration(`${NS}.chat.preferredLocation`),
      guard: event.affectsConfiguration(`${NS}.guard`),
    });
  });
}

/**
 * Persists a UI preference sent by the webview (`pref.set`). Written to user settings, like a choice made in
 * the Settings editor. Resolves false when the value is not allowed.
 */
export async function setUiPref(key: UiPrefKey, value: string): Promise<boolean> {
  const pref = parsePref(key, value);
  if (!pref) return false;
  await section().update(pref.configKey, pref.value, vscode.ConfigurationTarget.Global);
  return true;
}

/** Saves the `pi` executable the user picked (`piAtelier.pi.path`, machine scope, so user settings). */
export async function setPiPath(executable: string): Promise<void> {
  await section().update(CONFIG_KEYS.piPath, executable, vscode.ConfigurationTarget.Global);
}
