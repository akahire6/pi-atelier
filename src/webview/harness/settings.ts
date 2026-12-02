// Harness settings, kept in the URL query so a reload (or a shared link) restores them.

import type { Density, Platform as HostPlatform, ThemeKind } from "@shared/protocol/messages";
import type { HarnessLocale } from "./l10n";

export type PanelWidth = "280" | "420" | "900" | "fill";

export interface HarnessSettings {
  scenario: string;
  theme: ThemeKind;
  locale: HarnessLocale;
  width: PanelWidth;
  location: "sidebar" | "editor";
  os: HostPlatform;
  density: Density;
  speed: number;
  tokPerSec: number;
  autoplay: boolean;
}

function detectOs(): HostPlatform {
  const ua = navigator.userAgent;
  if (/Mac/.test(ua)) return "mac";
  if (/Win/.test(ua)) return "windows";
  return "linux";
}

export function defaultSettings(): HarnessSettings {
  return {
    scenario: "stream-thinking-answer",
    theme: "dark",
    locale: "en",
    width: "420",
    location: "sidebar",
    os: detectOs(),
    density: "standard",
    speed: 1,
    tokPerSec: 40,
    autoplay: true,
  };
}

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function num(value: string | null, fallback: number, min: number, max: number): number {
  const n = value === null ? Number.NaN : Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function readSettings(search = location.search): HarnessSettings {
  const q = new URLSearchParams(search);
  const d = defaultSettings();
  return {
    scenario: q.get("scenario") ?? d.scenario,
    theme: pick(q.get("theme"), ["dark", "light", "hcDark", "hcLight"], d.theme),
    locale: pick(q.get("locale"), ["en", "ja", "pseudo"], d.locale),
    width: pick(q.get("width"), ["280", "420", "900", "fill"], d.width),
    location: pick(q.get("location"), ["sidebar", "editor"], d.location),
    os: pick(q.get("os"), ["mac", "windows", "linux"], d.os),
    density: pick(q.get("density"), ["focus", "standard", "verbose"], d.density),
    speed: num(q.get("speed"), d.speed, 0.1, 20),
    tokPerSec: num(q.get("tps"), d.tokPerSec, 1, 400),
    autoplay: q.get("autoplay") !== "0",
  };
}

export function writeSettings(settings: HarnessSettings): void {
  const q = new URLSearchParams(location.search);
  q.set("scenario", settings.scenario);
  q.set("theme", settings.theme);
  q.set("locale", settings.locale);
  q.set("width", settings.width);
  q.set("location", settings.location);
  q.set("os", settings.os);
  q.set("density", settings.density);
  q.set("speed", String(settings.speed));
  q.set("tps", String(settings.tokPerSec));
  q.set("autoplay", settings.autoplay ? "1" : "0");
  history.replaceState(null, "", `${location.pathname}?${q.toString()}`);
}

/** Persisted webview state per scenario in sessionStorage, so reloading the harness restores the draft. */
export function sessionStorageFor(key: string) {
  const name = `pia-harness-state:${key}`;
  return {
    load(): unknown {
      try {
        const raw = sessionStorage.getItem(name);
        return raw ? JSON.parse(raw) : undefined;
      } catch {
        return undefined;
      }
    },
    save(state: unknown): void {
      try {
        sessionStorage.setItem(name, JSON.stringify(state));
      } catch {
        // Storage full or disabled: the harness simply forgets.
      }
    },
  };
}
