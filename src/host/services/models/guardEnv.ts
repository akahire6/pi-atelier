// What the host hands to the guard extension (src/pi-extensions/guard) when it starts Pi.
//
//   GUARD_CONFIG_ENV = "PIA_GUARD_CONFIG"
//   guardLaunchEnv(settings, outputDir?)   → { PIA_GUARD_CONFIG: "<json>" }, for SessionDeps.getLaunchEnv
//
// The guard deletes the variable from `process.env` after reading it. The JSON shape is duplicated in
// src/pi-extensions/guard/truncate.ts (`GuardConfig`) because the two areas may not import each other.
// No `vscode` import.

export const GUARD_CONFIG_ENV = "PIA_GUARD_CONFIG";

export interface GuardSettings {
  /** `piAtelier.guard.enabled`. */
  enabled: boolean;
  /** `piAtelier.guard.capTokens`; 0 = from the model's context window. */
  capTokens: number;
}

export interface GuardRuntimeConfig {
  enabled: boolean;
  capTokens?: number;
  outputDir?: string;
}

export function encodeGuardConfig(settings: GuardSettings, outputDir?: string): string {
  const config: GuardRuntimeConfig = { enabled: settings.enabled };
  if (Number.isFinite(settings.capTokens) && settings.capTokens > 0) config.capTokens = Math.floor(settings.capTokens);
  if (outputDir) config.outputDir = outputDir;
  return JSON.stringify(config);
}

export function guardLaunchEnv(settings: GuardSettings, outputDir?: string): Record<string, string> {
  return { [GUARD_CONFIG_ENV]: encodeGuardConfig(settings, outputDir) };
}

/** Reads the two settings with their defaults (enabled, 0). */
export function readGuardSettings(get: (key: string) => unknown): GuardSettings {
  const enabled = get("guard.enabled");
  const cap = get("guard.capTokens");
  return {
    enabled: enabled !== false,
    capTokens: typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0,
  };
}
