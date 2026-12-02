// Entry of the settings webview bundle (an editor tab; see src/host/webview/settingsPanel.ts).
//
// Same order as the chat (design §12): read the init payload, configure localization before the first render,
// restore local state (inside the client), render, then post `ready`.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { readInitPayload } from "../platform/init";
import { configureLocalization } from "../platform/l10n";
import { SettingsApp } from "./App";
import { createSettingsClient } from "./client";
import { createVsCodeSettingsHost } from "./host";

function reducedMotion(): boolean {
  if (document.body.classList.contains("vscode-reduce-motion")) return true;
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function boot(): void {
  const container = document.getElementById("root");
  if (!container) return;
  const init = readInitPayload();
  configureLocalization(init);
  const client = createSettingsClient({
    host: createVsCodeSettingsHost(),
    locale: init.locale,
    platform: init.platform,
    theme: init.theme,
    reducedMotion: reducedMotion(),
  });
  createRoot(container).render(
    <StrictMode>
      <SettingsApp client={client} />
    </StrictMode>,
  );
  client.start();
}

boot();
