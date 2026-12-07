// Maps VS Code configuration values (`piAtelier.*`) to the typed settings the rest of the host uses.
// Pure: values are read through a getter, so this runs under Vitest. Settings files are user input:
// every value is validated and anything unexpected falls back to the default.

import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol/common";
import type { UiPrefKey } from "@shared/protocol/intents";
import { DEFAULT_UI_CONFIG, type UiConfig } from "@shared/protocol/messages";
import type { PiSettings, SessionConfig } from "../ports";
import { readWebSettings } from "../services/web/settings";

/** Reads one key below `piAtelier.` (for example `chat.density`). Returns undefined when unset. */
export type ConfigGet = (key: string) => unknown;

/** Configuration keys, relative to the `piAtelier` section. */
export const CONFIG_KEYS = {
  piPath: "pi.path",
  piExtraArgs: "pi.extraArgs",
  piEnv: "pi.env",
  defaultMode: "approval.defaultMode",
  notifyWhenHidden: "approval.notifyWhenHidden",
  autoAllowReadOnlyShell: "approval.autoAllowReadOnlyShell",
  autoApproveWebSearch: "approval.autoApproveWebSearch",
  checkpointsEnabled: "checkpoints.enabled",
  preferredLocation: "chat.preferredLocation",
  density: "chat.density",
  thinking: "chat.thinking",
  sendKey: "chat.sendKey",
  enterWhileStreaming: "chat.enterWhileStreaming",
  pinPrompt: "chat.pinPrompt",
  renderMath: "chat.renderMath",
  renderMermaid: "chat.renderMermaid",
  maxContentWidth: "chat.maxContentWidth",
  showTimestamps: "chat.showTimestamps",
  newSessionShortcut: "chat.newSessionShortcut",
  showPerf: "local.showPerf",
  meterThreshold: "context.meterThreshold",
} as const;

/** Sections whose change affects `UiConfig` (checked with `affectsConfiguration`). */
export const UI_CONFIG_SECTIONS = ["piAtelier.chat", "piAtelier.local.showPerf", "piAtelier.context.meterThreshold"];

const DENSITIES = ["focus", "standard", "verbose"] as const;
const THINKING_DISPLAYS = ["collapsed", "preview", "expanded"] as const;
const SEND_KEYS = ["enter", "modEnter"] as const;
const STREAMING_DELIVERIES = ["steer", "followUp"] as const;
const MERMAID_MODES = ["off", "onClick", "auto"] as const;
export const CHAT_LOCATIONS = ["secondary", "primary", "editor"] as const;
export type ChatLocationPref = (typeof CHAT_LOCATIONS)[number];

/** Modes allowed in an untrusted workspace (core.md 10.4). */
export const UNTRUSTED_MODES: readonly PermissionMode[] = ["ask", "plan"];

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function number(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function readUiConfig(get: ConfigGet): UiConfig {
  const d = DEFAULT_UI_CONFIG;
  return {
    density: oneOf(DENSITIES, get(CONFIG_KEYS.density), d.density),
    thinking: oneOf(THINKING_DISPLAYS, get(CONFIG_KEYS.thinking), d.thinking),
    sendKey: oneOf(SEND_KEYS, get(CONFIG_KEYS.sendKey), d.sendKey),
    enterWhileStreaming: oneOf(STREAMING_DELIVERIES, get(CONFIG_KEYS.enterWhileStreaming), d.enterWhileStreaming),
    pinPrompt: bool(get(CONFIG_KEYS.pinPrompt), d.pinPrompt),
    renderMath: bool(get(CONFIG_KEYS.renderMath), d.renderMath),
    renderMermaid: oneOf(MERMAID_MODES, get(CONFIG_KEYS.renderMermaid), d.renderMermaid),
    maxContentWidth: number(get(CONFIG_KEYS.maxContentWidth), d.maxContentWidth, 0, 100_000),
    showPerf: bool(get(CONFIG_KEYS.showPerf), d.showPerf),
    meterThreshold: number(get(CONFIG_KEYS.meterThreshold), d.meterThreshold, 0, 100),
    showTimestamps: bool(get(CONFIG_KEYS.showTimestamps), d.showTimestamps),
  };
}

const MAX_ARGS = 256;
const MAX_ARG_CHARS = 8_192;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function readPiSettings(get: ConfigGet): PiSettings {
  const path = get(CONFIG_KEYS.piPath);
  const extraArgs = get(CONFIG_KEYS.piExtraArgs);
  const env = get(CONFIG_KEYS.piEnv);
  return {
    path: typeof path === "string" ? path.trim() : "",
    extraArgs: Array.isArray(extraArgs)
      ? extraArgs
          .filter((arg): arg is string => typeof arg === "string" && arg.length <= MAX_ARG_CHARS)
          .slice(0, MAX_ARGS)
      : [],
    env:
      env !== null && typeof env === "object" && !Array.isArray(env)
        ? Object.fromEntries(
            Object.entries(env).filter(
              (entry): entry is [string, string] => ENV_NAME.test(entry[0]) && typeof entry[1] === "string",
            ),
          )
        : {},
  };
}

/**
 * Session settings. In an untrusted workspace, `getUserOnly` must ignore workspace and folder values (a
 * repository must not be able to switch its own approval mode), and only `ask` / `plan` are allowed.
 */
export function readSessionConfig(get: ConfigGet, getUserOnly: ConfigGet, trusted: boolean): SessionConfig {
  const read = trusted ? get : getUserOnly;
  let defaultMode = oneOf(PERMISSION_MODES, read(CONFIG_KEYS.defaultMode), "ask");
  if (!trusted && !UNTRUSTED_MODES.includes(defaultMode)) defaultMode = "ask";
  return {
    defaultMode,
    notifyWhenHidden: bool(get(CONFIG_KEYS.notifyWhenHidden), true),
    enterWhileStreaming: oneOf(
      STREAMING_DELIVERIES,
      get(CONFIG_KEYS.enterWhileStreaming),
      DEFAULT_UI_CONFIG.enterWhileStreaming,
    ),
    // Read like the mode: in an untrusted workspace a repository must not switch checkpoints off for itself.
    checkpointsEnabled: bool(read(CONFIG_KEYS.checkpointsEnabled), true),
    // An approval switch: read like the mode (the setting is application-scoped as well).
    autoAllowReadOnlyShell: bool(read(CONFIG_KEYS.autoAllowReadOnlyShell), true),
    autoApproveWebSearch: bool(read(CONFIG_KEYS.autoApproveWebSearch), false),
    // What may be fetched without asking: never widened by a workspace (application / machine scope, C-3).
    webLocalFetch: readWebSettings(get, getUserOnly).allowLocalFetch,
    webAllowedDomains: readWebSettings(get, getUserOnly).allowedDomains,
  };
}

export function readPreferredLocation(get: ConfigGet): ChatLocationPref {
  return oneOf(CHAT_LOCATIONS, get(CONFIG_KEYS.preferredLocation), "secondary");
}

/** The secondary side bar became a contribution target in VS Code 1.106. */
export const SECONDARY_SIDEBAR_MIN = { major: 1, minor: 106 } as const;

export function supportsSecondarySidebar(vscodeVersion: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(vscodeVersion);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return (
    major > SECONDARY_SIDEBAR_MIN.major ||
    (major === SECONDARY_SIDEBAR_MIN.major && minor >= SECONDARY_SIDEBAR_MIN.minor)
  );
}

/** Value of the `piAtelier.chatInPrimary` context key. */
export function chatInPrimary(vscodeVersion: string, location: ChatLocationPref): boolean {
  return location === "primary" || !supportsSecondarySidebar(vscodeVersion);
}

/** The fields of `next` that differ from `previous`. */
export function diffUiConfig(previous: UiConfig, next: UiConfig): Partial<UiConfig> {
  const patch: Partial<UiConfig> = {};
  for (const key of Object.keys(next) as (keyof UiConfig)[]) {
    if (previous[key] !== next[key]) (patch as Record<string, unknown>)[key] = next[key];
  }
  return patch;
}

/** Setting key and validated value for a `pref.set` intent, or null when the value is not allowed. */
export function parsePref(key: UiPrefKey, value: string): { configKey: string; value: string } | null {
  switch (key) {
    case "density":
      return (DENSITIES as readonly string[]).includes(value) ? { configKey: CONFIG_KEYS.density, value } : null;
    case "thinking":
      return (THINKING_DISPLAYS as readonly string[]).includes(value)
        ? { configKey: CONFIG_KEYS.thinking, value }
        : null;
    default:
      return null;
  }
}
