// Creates a mock host + platform pair the way main.tsx does in a real webview, for the harness and the gallery.

import { DEFAULT_UI_CONFIG, type InitPayload, type UiConfig } from "@shared/protocol/messages";
import { defaultInitPayload } from "../platform/init";
import { configureLocalization } from "../platform/l10n";
import { createPlatform, type Platform } from "../platform/platform";
import { bundleFor, type HarnessLocale, langFor } from "./l10n";
import { ScenarioHost, type ScenarioHostOptions } from "./ScenarioHost";
import type { HarnessSource } from "./sources";

export interface MountOptions {
  source: HarnessSource;
  locale: HarnessLocale;
  location: InitPayload["location"];
  theme: InitPayload["theme"];
  os: InitPayload["platform"];
  config?: Partial<UiConfig>;
  host?: Omit<ScenarioHostOptions, "source" | "config">;
  /** Follow body theme classes (the harness page) or not (gallery cells with their own theme). */
  observeTheme?: boolean;
  /** Show the chat as an incognito chat (`InitPayload.incognito`). */
  incognito?: boolean;
}

export interface Mounted {
  host: ScenarioHost;
  platform: Platform;
  dispose(): void;
}

/** Configures localization (global!) and creates the pair. Call `platform.start()` after the App has rendered. */
export function mountHarness(options: MountOptions): Mounted {
  const config: UiConfig = { ...DEFAULT_UI_CONFIG, ...options.config };
  const init = defaultInitPayload({
    location: options.location,
    locale: langFor(options.locale),
    l10n: bundleFor(options.locale),
    theme: options.theme,
    platform: options.os,
    config,
    productName: "Pi Atelier (harness)",
    extensionVersion: "harness",
  });
  if (options.incognito) init.incognito = true;
  configureLocalization(init);
  const host = new ScenarioHost({ ...options.host, source: options.source, config });
  const platform = createPlatform({
    host,
    init,
    now: host.now,
    observeTheme: options.observeTheme ?? true,
  });
  return {
    host,
    platform,
    dispose() {
      platform.dispose();
      host.dispose();
    },
  };
}
