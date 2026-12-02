// Connection state above the composer: reconnecting (resync), Pi starting, switching session, and a session file
// changed by another process. Short states only appear after a delay so they do not flash.

import * as l10n from "@vscode/l10n";
import { useEffect, useState } from "react";
import { useChat, useSend, useSnapshot } from "../platform";
import { Banner, Button } from "../ui";

/** True once `active` has stayed true for `delayMs`. */
function useDelayed(active: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && shown;
}

export function ConnectionBanner() {
  const send = useSend();
  const status = useChat((s) => s.status);
  const link = useSnapshot((s) => s.link.state);
  const externallyModified = useSnapshot((s) => s.session?.externallyModified === true);

  const resyncing = useDelayed(status === "resyncing", 600);
  const starting = useDelayed(status === "live" && link === "starting", 400);
  const switching = useDelayed(status === "live" && link === "switching", 400);

  if (resyncing) return <Banner tone="neutral" busy title={l10n.t("Reconnecting…")} />;
  if (starting) return <Banner tone="neutral" busy title={l10n.t("Starting Pi…")} />;
  if (switching) return <Banner tone="neutral" busy title={l10n.t("Switching session…")} />;
  if (externallyModified) {
    return (
      <Banner
        tone="warning"
        title={l10n.t("Another program changed this session file.")}
        actions={
          <Button size="sm" onClick={() => send({ kind: "open.sessionFile" })}>
            {l10n.t("Open session file")}
          </Button>
        }
      >
        {l10n.t("What you see here may be out of date.")}
      </Banner>
    );
  }
  return null;
}
