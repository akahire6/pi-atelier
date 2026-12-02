// The settings view (design §6.3): header, five tabs, inline notices and the unsaved-changes bar.
//
//   ┌ Pi Atelier settings ─ [Models] [MCP] [Web search] [Permissions] [Advanced] ┐
//   │ notices (results of actions)                                               │
//   │ tab content (scrolls)                                                      │
//   │ [!] 2 unsaved changes               [Review diff and save] [Discard]       │
//   └────────────────────────────────────────────────────────────────────────────┘

import type { SettingsTab } from "@shared/protocol/settings";
import * as l10n from "@vscode/l10n";
import { Banner, Spinner, Tabs, TooltipProvider } from "../ui";
import { SETTINGS_TABS, type SettingsClient } from "./client";
import { SettingsProvider, useClient, useSettings, useSnap } from "./context";
import { ProposalsBar } from "./ProposalsBar";
import { AdvancedTab } from "./tabs/AdvancedTab";
import { McpTab } from "./tabs/McpTab";
import { ModelsTab } from "./tabs/ModelsTab";
import { PermissionsTab } from "./tabs/PermissionsTab";
import { WebTab } from "./tabs/WebTab";
import "./settings.css";

export function tabLabel(tab: SettingsTab): string {
  switch (tab) {
    case "models":
      return l10n.t("Models");
    case "mcp":
      return l10n.t("MCP");
    case "web":
      return l10n.t("Web search");
    case "permissions":
      return l10n.t("Permissions");
    case "advanced":
      return l10n.t("Advanced");
  }
}

function Notices() {
  const notices = useSettings((state) => state.notices);
  const client = useClient();
  if (notices.length === 0) return null;
  return (
    <div className="pia-settings__notices">
      {notices.map((notice) => (
        <Banner
          key={notice.id}
          tone={notice.tone === "success" ? "info" : notice.tone}
          icon={notice.tone === "success" ? "check" : undefined}
          live={notice.tone === "error" ? "alert" : "status"}
          title={notice.text}
          onDismiss={() => client.actions.dismiss(notice.id)}
        />
      ))}
    </div>
  );
}

function RestrictedBanner() {
  const trusted = useSnap((s) => s.workspace.trusted);
  if (trusted) return null;
  return (
    <Banner tone="info" icon="shield" live="none" title={l10n.t("Restricted Mode")}>
      {l10n.t(
        "This workspace is not trusted: chats are limited to the Ask and Plan modes, and project files (.pi) are not edited here.",
      )}
    </Banner>
  );
}

function Panels() {
  const tab = useSettings((state) => state.tab);
  const client = useClient();
  return (
    <Tabs.Root
      className="pia-settings__tabs"
      value={tab}
      onValueChange={(value) => {
        if ((SETTINGS_TABS as readonly unknown[]).includes(value)) client.actions.setTab(value as SettingsTab);
      }}
    >
      <Tabs.List className="pia-settings__tablist" aria-label={l10n.t("Settings sections")}>
        {SETTINGS_TABS.map((value) => (
          <Tabs.Tab key={value} value={value}>
            {tabLabel(value)}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      <div className="pia-settings__scroll">
        <div className="pia-settings__content">
          <RestrictedBanner />
          <Notices />
          <Tabs.Panel value="models">
            <ModelsTab />
          </Tabs.Panel>
          <Tabs.Panel value="mcp">
            <McpTab />
          </Tabs.Panel>
          <Tabs.Panel value="web">
            <WebTab />
          </Tabs.Panel>
          <Tabs.Panel value="permissions">
            <PermissionsTab />
          </Tabs.Panel>
          <Tabs.Panel value="advanced">
            <AdvancedTab />
          </Tabs.Panel>
        </div>
      </div>
    </Tabs.Root>
  );
}

function Shell() {
  const status = useSettings((state) => state.status);
  const theme = useSettings((state) => state.theme);
  const reducedMotion = useSettings((state) => state.reducedMotion);
  return (
    <div className="pia-root pia-settings" data-theme={theme} {...(reducedMotion ? { "data-reduced-motion": "" } : {})}>
      <header className="pia-settings__header">
        <h1 className="pia-settings__title">{l10n.t("Pi Atelier Settings")}</h1>
      </header>
      {status === "connecting" ? (
        <div className="pia-settings__connecting" role="status">
          <Spinner />
          <span>{l10n.t("Loading settings…")}</span>
        </div>
      ) : (
        <>
          <Panels />
          <ProposalsBar />
        </>
      )}
    </div>
  );
}

export function SettingsApp({ client }: { client: SettingsClient }) {
  return (
    <SettingsProvider client={client}>
      <TooltipProvider>
        <Shell />
      </TooltipProvider>
    </SettingsProvider>
  );
}
