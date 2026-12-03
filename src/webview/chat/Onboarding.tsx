// Onboarding states driven by `snapshot.onboarding` (design §6.4). Blocking kinds replace the transcript with a
// full-panel state; the others are banners above the composer and input stays enabled.

import type { OnboardingAction } from "@shared/protocol/intents";
import { BLOCKING_ONBOARDING, type OnboardingVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useSend, useSnapshot } from "../platform";
import { Banner, Button, EmptyState } from "../ui";

export function isBlockingOnboarding(onboarding: OnboardingVM | undefined): onboarding is OnboardingVM {
  return onboarding !== undefined && BLOCKING_ONBOARDING.includes(onboarding.kind);
}

function useOnboardingAction(): (action: OnboardingAction) => void {
  const send = useSend();
  return (action) => send({ kind: "onboarding.action", action });
}

/** Full-panel state for `piMissing`, `piTooOld`, `noModel` and `crashed`. */
export function OnboardingPanel({ onboarding }: { onboarding: OnboardingVM }) {
  const act = useOnboardingAction();
  const send = useSend();
  const stderrTail = useSnapshot((s) => s.link.stderrTail);

  switch (onboarding.kind) {
    case "piMissing":
      return (
        <EmptyState
          icon="terminal"
          title={l10n.t("Pi was not found")}
          actions={
            <>
              <Button variant="primary" icon="link-external" onClick={() => act("openInstallGuide")}>
                {l10n.t("How to install Pi")}
              </Button>
              <Button icon="folder-opened" onClick={() => act("pickPiPath")}>
                {l10n.t("Choose the pi executable…")}
              </Button>
              <Button icon="refresh" onClick={() => act("retryDetect")}>
                {l10n.t("Search again")}
              </Button>
            </>
          }
        >
          <p className="pia-onboarding__p">
            {l10n.t("Pi Atelier is a chat for the Pi coding agent, which needs to be installed first.")}
          </p>
          {onboarding.configuredPath && (
            <p className="pia-onboarding__p">
              {l10n.t("Configured path:")} <code className="pia-onboarding__code">{onboarding.configuredPath}</code>
            </p>
          )}
          {onboarding.searched.length > 0 && (
            <>
              <p className="pia-onboarding__p">{l10n.t("These locations were searched:")}</p>
              <ul className="pia-onboarding__list">
                {onboarding.searched.map((place) => (
                  <li key={place}>
                    <code className="pia-onboarding__code">{place}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
        </EmptyState>
      );

    case "piTooOld":
      return (
        <EmptyState
          icon="warning"
          title={l10n.t("Pi {0} is too old", onboarding.version)}
          actions={
            <>
              <Button variant="primary" icon="link-external" onClick={() => act("openInstallGuide")}>
                {l10n.t("How to update Pi")}
              </Button>
              <Button icon="refresh" onClick={() => act("retryDetect")}>
                {l10n.t("Check again")}
              </Button>
            </>
          }
        >
          <p className="pia-onboarding__p">
            {l10n.t("Pi Atelier needs Pi {0} or later. Found {1}.", onboarding.minVersion, onboarding.version)}
          </p>
        </EmptyState>
      );

    case "noModel": {
      const found = onboarding.detectedServers;
      return (
        <EmptyState
          icon="server-process"
          title={l10n.t("Set up a model")}
          actions={
            <>
              <Button variant="primary" icon="search" onClick={() => act("detectServers")}>
                {l10n.t("Detect local servers")}
              </Button>
              <Button icon="gear" onClick={() => act("openModelSettings")}>
                {l10n.t("Open model settings")}
              </Button>
            </>
          }
        >
          <p className="pia-onboarding__p">
            {l10n.t(
              "Pi has no model to talk to yet. Connect a local server such as llama.cpp or Ollama, or add a provider.",
            )}
          </p>
          {found !== undefined && (
            <p className="pia-onboarding__p" role="status">
              {found === 0
                ? l10n.t("No local model server was found.")
                : found === 1
                  ? l10n.t("Found 1 local model server.")
                  : l10n.t("Found {0} local model servers.", found)}
            </p>
          )}
        </EmptyState>
      );
    }

    case "crashed": {
      const detail = onboarding.detail ?? stderrTail;
      return (
        <EmptyState
          icon="error"
          title={l10n.t("Pi keeps stopping")}
          actions={
            <>
              <Button variant="primary" icon="debug-restart" onClick={() => send({ kind: "process.restart" })}>
                {l10n.t("Restart Pi")}
              </Button>
              <Button icon="output" onClick={() => send({ kind: "open.logs" })}>
                {l10n.t("Show logs")}
              </Button>
            </>
          }
        >
          <p className="pia-onboarding__p">{l10n.t("The Pi process exited several times in a row.")}</p>
          {detail && <pre className="pia-onboarding__stderr pia-mono">{detail}</pre>}
        </EmptyState>
      );
    }

    case "bridgeConflict":
      return (
        <EmptyState
          icon="shield"
          title={l10n.t("Pi was stopped: the approval bridge is not available")}
          actions={
            <>
              <Button variant="primary" icon="debug-restart" onClick={() => send({ kind: "process.restart" })}>
                {l10n.t("Restart Pi")}
              </Button>
              <Button icon="output" onClick={() => send({ kind: "open.logs" })}>
                {l10n.t("Show logs")}
              </Button>
            </>
          }
        >
          <p className="pia-onboarding__p">
            {l10n.t(
              "Pi Atelier asks for your approval through its /{0} command, but that command is not its own, even after a restart. Usually another Pi extension also registers /{0}, and Pi then renames both. Nothing is sent to Pi until this is resolved.",
              "pia",
            )}
          </p>
          {onboarding.others.length > 0 && (
            <>
              <p className="pia-onboarding__p">{l10n.t("Other extensions that register /{0}:", "pia")}</p>
              <ul className="pia-onboarding__list">
                {onboarding.others.map((other) => (
                  <li key={other}>
                    <code className="pia-onboarding__code">{other}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="pia-onboarding__p">{l10n.t("Remove or rename the other command, then restart Pi.")}</p>
        </EmptyState>
      );

    // Banner kinds never reach the panel.
    case "serverDown":
    case "untrusted":
      return null;
  }
}

/** Banners for `serverDown` and `untrusted`. Renders nothing for other kinds. */
export function OnboardingBanner() {
  const onboarding = useSnapshot((s) => s.onboarding);
  const act = useOnboardingAction();
  if (!onboarding) return null;

  if (onboarding.kind === "serverDown") {
    return (
      <Banner
        tone="warning"
        icon="debug-disconnect"
        title={l10n.t("Can't reach the model server for {0}", onboarding.model)}
        onDismiss={() => act("dismiss")}
        actions={
          <>
            <Button size="sm" variant="primary" onClick={() => act("retryConnect")}>
              {l10n.t("Retry")}
            </Button>
            <Button size="sm" icon="search" onClick={() => act("detectServers")}>
              {l10n.t("Detect local servers")}
            </Button>
            <Button size="sm" onClick={() => act("openModelSettings")}>
              {l10n.t("Model settings")}
            </Button>
          </>
        }
      >
        {onboarding.baseUrl && <code className="pia-onboarding__code">{onboarding.baseUrl}</code>}
        {onboarding.detail && <div className="pia-onboarding__detail pia-mono">{onboarding.detail}</div>}
      </Banner>
    );
  }

  if (onboarding.kind === "untrusted" && onboarding.outsideWorkspace === true) {
    return (
      <Banner
        tone="info"
        icon="workspace-untrusted"
        title={l10n.t("Outside this workspace")}
        onDismiss={() => act("dismiss")}
      >
        {l10n.t(
          "This chat works in a folder outside this workspace, which is not trusted here: only the Ask and Plan modes are available, and project resources in .pi are ignored. Open the folder in its own window to use every mode.",
        )}
      </Banner>
    );
  }

  if (onboarding.kind === "untrusted") {
    return (
      <Banner
        tone="info"
        icon="workspace-untrusted"
        title={l10n.t("Restricted Mode")}
        onDismiss={() => act("dismiss")}
        actions={
          <Button size="sm" onClick={() => act("manageTrust")}>
            {l10n.t("Manage workspace trust")}
          </Button>
        }
      >
        {l10n.t("Only the Ask and Plan modes are available, and project resources in .pi are ignored.")}
      </Banner>
    );
  }

  return null;
}
