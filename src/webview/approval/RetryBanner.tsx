// Automatic retry countdown (run phase `retryWait`) with a cancel action (`retry.abort`). The raw provider error is
// shown as-is. The countdown text is not a live region (it changes every second); the dock announces the retry once.

import type { RetryVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useState } from "react";
import { useNow, useSend } from "../platform";
import { Banner, Button } from "../ui";

export function RetryBanner({ retry }: { retry: RetryVM }) {
  const send = useSend();
  const now = useNow(1000);
  const [cancelled, setCancelled] = useState(false);
  const seconds = Math.max(0, Math.ceil((retry.until - now) / 1000));
  const title =
    retry.kind === "summarization"
      ? l10n.t("Retrying the summary in {0} s (attempt {1}/{2})", seconds, retry.attempt, retry.maxAttempts)
      : l10n.t("Retrying in {0} s (attempt {1}/{2})", seconds, retry.attempt, retry.maxAttempts);
  return (
    <Banner
      tone="warning"
      icon="sync"
      live="none"
      className="pia-dock__retry"
      title={title}
      actions={
        <Button
          size="sm"
          icon="debug-stop"
          disabled={cancelled}
          onClick={() => {
            setCancelled(true);
            send({ kind: "retry.abort" });
          }}
        >
          {l10n.t("Cancel retry")}
        </Button>
      }
    >
      <span className="pia-mono pia-dock__raw">{retry.error}</span>
    </Banner>
  );
}
