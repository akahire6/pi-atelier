// The chat shell: providers, the layout regions of wireframe §6.1, onboarding, and the other lanes' components.
//
//   ┌ header ─────────────────────────────┐  SessionHeader (lane 4)
//   │ main: transcript                    │  MessageList (lane 5)  |  OnboardingPanel when blocking (lane 4)
//   ├ bottom ─────────────────────────────┤
//   │   toasts (float above)              │  ToastHost (lane 4)
//   │   connection / onboarding banners   │  lane 4
//   │   approval dock                     │  ApprovalDock (lane 8)
//   │   widgets (aboveEditor)             │  Widgets (lane 8)
//   │   composer                          │  Composer (lane 7) with ModePicker (lane 8) in its controls row
//   │   widgets (belowEditor)             │  Widgets (lane 8)
//   │   footer: phase · perf · meter      │  Footer (lane 4) hosting ContextMeter (lane 7), StatusStrip (lane 8)
//   └─────────────────────────────────────┘

import * as l10n from "@vscode/l10n";
import type { CSSProperties } from "react";
import { ApprovalDock, ModePicker, Widgets } from "../approval/ApprovalDock";
import { Composer } from "../composer/Composer";
import { type Platform, PlatformProvider, useChat, useConfig, useSnapshot } from "../platform";
import { MessageList } from "../transcript/MessageList";
import { LiveRegions, Spinner, ToastHost, TooltipProvider } from "../ui";
import { ConnectionBanner } from "./ConnectionBanner";
import { RegionBoundary } from "./ErrorBoundary";
import { Footer } from "./Footer";
import { isBlockingOnboarding, OnboardingBanner, OnboardingPanel } from "./Onboarding";
import { RunAnnouncer } from "./RunAnnouncer";
import { SessionHeader } from "./SessionHeader";
import "./chat.css";

function Connecting() {
  return (
    <div className="pia-app__connecting" role="status">
      <Spinner />
      <span>{l10n.t("Connecting to Pi…")}</span>
    </div>
  );
}

function ChatShell() {
  const location = useChat((s) => s.host.location);
  const theme = useChat((s) => s.theme);
  const reducedMotion = useChat((s) => s.reducedMotion);
  const status = useChat((s) => s.status);
  const maxContentWidth = useConfig((c) => c.maxContentWidth);
  const density = useConfig((c) => c.density);
  const onboarding = useSnapshot((s) => s.onboarding);
  const switching = useSnapshot((s) => s.link.state === "switching");

  const blocking = isBlockingOnboarding(onboarding);
  const canSend = status === "live" && !blocking && !switching;
  const style = {
    "--pia-content-max": location === "editor" && maxContentWidth > 0 ? `${maxContentWidth}px` : "none",
  } as CSSProperties;

  return (
    <div
      className="pia-root pia-app"
      data-location={location}
      data-theme={theme}
      data-density={density}
      {...(reducedMotion ? { "data-reduced-motion": "" } : {})}
      style={style}
    >
      <RegionBoundary region="header">
        <SessionHeader />
      </RegionBoundary>

      <main className="pia-app__main" aria-label={l10n.t("Conversation")}>
        <RegionBoundary region="transcript">
          {blocking ? (
            <div className="pia-app__onboarding">
              <OnboardingPanel onboarding={onboarding} />
            </div>
          ) : status === "connecting" ? (
            <Connecting />
          ) : (
            <MessageList />
          )}
        </RegionBoundary>
      </main>

      <div className="pia-app__bottom">
        <ToastHost />
        <div className="pia-column pia-app__stack">
          <ConnectionBanner />
          {!blocking && <OnboardingBanner />}
          {!blocking && (
            <RegionBoundary region="dock">
              <ApprovalDock />
              <Widgets placement="aboveEditor" />
            </RegionBoundary>
          )}
          <RegionBoundary region="composer">
            <Composer canSend={canSend} modePicker={<ModePicker />} />
          </RegionBoundary>
          {!blocking && (
            <RegionBoundary region="widgets">
              <Widgets placement="belowEditor" />
            </RegionBoundary>
          )}
          <RegionBoundary region="footer">
            <Footer />
          </RegionBoundary>
        </div>
      </div>

      <LiveRegions />
      <RunAnnouncer />
    </div>
  );
}

/** The chat webview. `main.tsx` creates the platform; the harness and tests pass their own. */
export function App({ platform }: { platform: Platform }) {
  return (
    <PlatformProvider platform={platform}>
      <TooltipProvider delay={500}>
        <ChatShell />
      </TooltipProvider>
    </PlatformProvider>
  );
}
