// Entry of the chat webview bundle (sidebar view and editor tab).
//
// Order matters (design §12): read the init payload, configure localization and theme before the first render,
// restore local state (inside createPlatform), paint the skeleton, then post `ready`.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createVsCodeHost } from "../platform/host";
import { readInitPayload } from "../platform/init";
import { configureLocalization } from "../platform/l10n";
import { createPlatform } from "../platform/platform";
import { App } from "./App";

function boot(): void {
  const container = document.getElementById("root");
  if (!container) return;
  const init = readInitPayload();
  configureLocalization(init);
  const host = createVsCodeHost();
  const platform = createPlatform({ host, init });
  createRoot(container).render(
    <StrictMode>
      <App platform={platform} />
    </StrictMode>,
  );
  platform.start();
}

boot();
