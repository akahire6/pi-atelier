// Footer / status strip (wireframe §6.1, last lines; design §10): the phase line with elapsed time, speed and TTFT,
// the stall hint, the restart affordance after a single crash, and the slots for the context meter (lane 7) and
// the extension status chips (lane 8).

import type { RunVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useEffect } from "react";
import { StatusStrip } from "../approval/ApprovalDock";
import { ContextMeter } from "../composer/Composer";
import { useAnnounce, useConfig, useFormat, useNow, useSend, useShallow, useSnapshot } from "../platform";
import { Button, Codicon, Spinner } from "../ui";
import { phaseIcon, phaseLabel } from "./phase";

/** "Thinking 12s", "Retrying in 4 s (attempt 1/3)". Nothing while idle. Elapsed time comes from `run.since`. */
function PhaseLine({ run, now }: { run: RunVM; now: number }) {
  const format = useFormat();
  if (run.phase === "idle") return null;
  const elapsed = now - run.since;
  let text = phaseLabel(run.phase);
  if (run.phase === "retryWait" && run.retry) {
    const seconds = Math.max(0, Math.ceil((run.retry.until - now) / 1000));
    text = l10n.t("Retrying in {0} s (attempt {1}/{2})", seconds, run.retry.attempt, run.retry.maxAttempts);
  } else if (elapsed >= 1000) {
    text = l10n.t({
      message: "{0} {1}",
      args: [text, format.duration(elapsed, { whole: true })],
      comment: ["A run phase followed by its elapsed time, for example 'Thinking 12s'"],
    });
  }
  const icon = phaseIcon(run.phase);
  return (
    <span className="pia-footer__phase" data-phase={run.phase}>
      {icon === "loading" ? <Spinner /> : <Codicon name={icon} />}
      <span>{text}</span>
    </span>
  );
}

function Perf({ run }: { run: RunVM }) {
  const format = useFormat();
  const parts: string[] = [];
  if (run.tokPerSec !== undefined) {
    const value = format.integer(Math.round(run.tokPerSec));
    parts.push(run.perfEstimated ? l10n.t("≈{0} tok/s", value) : l10n.t("{0} tok/s", value));
  }
  if (run.ttftMs !== undefined) parts.push(l10n.t("TTFT {0}", format.duration(run.ttftMs)));
  if (parts.length === 0) return null;
  return (
    <span
      className="pia-footer__perf"
      title={run.perfEstimated ? l10n.t("Estimated from characters: the server reported no usage.") : undefined}
    >
      {parts.join(" · ")}
    </span>
  );
}

function StallHint({ since, now }: { since: number; now: number }) {
  const send = useSend();
  const format = useFormat();
  const announce = useAnnounce();
  // The hint's seconds tick, so it is not a live region: say once that the model went quiet.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per stall, which `since` identifies
  useEffect(() => {
    announce(l10n.t("No response from the model for a while. The local server may be busy."));
  }, [since, announce]);
  return (
    <div className="pia-footer__hint" data-tone="warning">
      <Codicon name="watch" />
      <span>
        {l10n.t("No response for {0}. The local server may be busy.", format.duration(now - since, { whole: true }))}
      </span>
      <Button size="sm" variant="ghost" icon="debug-stop" onClick={() => send({ kind: "abort" })}>
        {l10n.t("Stop")}
      </Button>
    </div>
  );
}

function CrashHint({ error }: { error: string | undefined }) {
  const send = useSend();
  return (
    <div className="pia-footer__hint" data-tone="error" role="alert">
      <Codicon name="error" />
      <span>
        {l10n.t("Pi stopped unexpectedly.")}
        {error && <span className="pia-footer__raw pia-mono"> {error}</span>}
      </span>
      <Button size="sm" variant="primary" icon="debug-restart" onClick={() => send({ kind: "process.restart" })}>
        {l10n.t("Restart Pi")}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => send({ kind: "open.logs" })}>
        {l10n.t("Show logs")}
      </Button>
    </div>
  );
}

export function Footer() {
  const run = useSnapshot((s) => s.run);
  const crash = useSnapshot(
    useShallow((s) => ({ crashed: s.link.state === "crashed" && !s.onboarding, error: s.link.error })),
  );
  const showPerf = useConfig((c) => c.showPerf);
  const ticking = run.phase !== "idle" || run.stalledSince !== undefined;
  const now = useNow(1000, ticking);

  return (
    <footer className="pia-footer">
      <div className="pia-footer__row">
        <PhaseLine run={run} now={now} />
        {showPerf && <Perf run={run} />}
        <span className="pia-footer__spacer" />
        <ContextMeter />
      </div>
      {run.stalledSince !== undefined && <StallHint since={run.stalledSince} now={now} />}
      {crash.crashed && <CrashHint error={crash.error} />}
      <StatusStrip />
    </footer>
  );
}
