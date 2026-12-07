// The context meter (design §10), in the footer: tokens in context / window and the percentage, shown once usage
// reaches `config.meterThreshold`. Right after a compaction the host does not know the usage yet (`tokens: null`):
// the meter shows "—" until the next response reports it. The bar turns to the warning color at 70 % and the error
// color at 90 % (with an icon, never color alone). The popover has the numbers, a short breakdown of what is known,
// "Compact now" (`compact`) and the auto-compaction toggle (`autoCompact.set`).

import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useId } from "react";
import { useConfig, useFormat, useRequest, useShallow, useSnapshot } from "../platform";
import { Button, Codicon, Popover } from "../ui";
import "./composer.css";

export type MeterTone = "normal" | "warning" | "error" | "unknown";

export function meterTone(percent: number | null): MeterTone {
  if (percent === null) return "unknown";
  if (percent >= 90) return "error";
  if (percent >= 70) return "warning";
  return "normal";
}

/** What the meter can say about where the tokens went, from data the snapshot already has. */
function selectBreakdown(s: ChatSnapshot): { system: number | null; attachments: number; pending: number } {
  let system: number | null = null;
  for (let i = s.rows.length - 1; i >= 0; i--) {
    const row = s.rows[i];
    if (row?.kind === "system" && row.estTokens !== undefined) {
      system = row.estTokens;
      break;
    }
  }
  let attachments = 0;
  let pending = 0;
  for (const chip of s.tray) {
    if (chip.state !== "on") continue;
    pending++;
    attachments += chip.estTokens ?? 0;
  }
  return { system, attachments, pending };
}

function Details() {
  const format = useFormat();
  const request = useRequest();
  const toggleId = useId();
  const context = useSnapshot((s) => s.context);
  const running = useSnapshot((s) => s.run.phase !== "idle");
  const breakdown = useSnapshot(useShallow(selectBreakdown));
  if (!context) return null;
  const { tokens, window, percent } = context;
  const free = tokens === null ? null : Math.max(0, window - tokens);

  return (
    <div className="pia-meter-details">
      <Popover.Title>{l10n.t("Context window")}</Popover.Title>
      {tokens === null ? (
        <Popover.Description>
          {l10n.t("The context was just compacted. Usage is reported again after the next response.")}
        </Popover.Description>
      ) : null}
      <dl className="pia-meter-details__list">
        <dt>{l10n.t("In context")}</dt>
        <dd>
          {tokens === null
            ? "—"
            : l10n.t("{0} tokens ({1})", format.integer(tokens), format.percent(percent ?? (tokens / window) * 100))}
        </dd>
        <dt>{l10n.t("Window")}</dt>
        <dd>{l10n.t("{0} tokens", format.integer(window))}</dd>
        {free !== null && (
          <>
            <dt>{l10n.t("Free")}</dt>
            <dd>{l10n.t("{0} tokens", format.integer(free))}</dd>
          </>
        )}
        {breakdown.system !== null && (
          <>
            <dt>{l10n.t("System prompt and tools")}</dt>
            <dd>{l10n.t("≈{0} tokens", format.tokens(breakdown.system))}</dd>
          </>
        )}
        {breakdown.pending > 0 && (
          <>
            <dt>{l10n.t("Attachments for the next message")}</dt>
            <dd>{l10n.t("≈{0} tokens", format.tokens(breakdown.attachments))}</dd>
          </>
        )}
      </dl>
      <div className="pia-meter-details__toggle">
        <input
          id={toggleId}
          type="checkbox"
          checked={context.autoCompact}
          onChange={(event) =>
            void request({ kind: "autoCompact.set", enabled: event.currentTarget.checked }).catch(() => {})
          }
        />
        <label htmlFor={toggleId}>
          <span>{l10n.t("Compact automatically")}</span>
          <span className="pia-meter-details__hint">
            {l10n.t("When the context is nearly full, Pi summarizes older messages.")}
          </span>
        </label>
      </div>
      <div className="pia-meter-details__actions">
        <Button
          size="sm"
          variant="secondary"
          icon="fold-down"
          disabled={running}
          title={running ? l10n.t("Available when the agent is idle") : undefined}
          onClick={() => void request({ kind: "compact" }).catch(() => {})}
        >
          {l10n.t("Compact now")}
        </Button>
      </div>
    </div>
  );
}

/** Footer slot (design §10). Renders nothing without a context, or below the configured threshold. */
export function ContextMeter() {
  const context = useSnapshot((s) => s.context);
  const threshold = useConfig((c) => c.meterThreshold);
  const format = useFormat();
  if (!context) return null;
  const { tokens, window, percent } = context;
  if (percent !== null && percent < threshold) return null;

  const tone = meterTone(percent);
  const used = tokens === null ? "—" : format.tokens(tokens);
  const text =
    percent === null
      ? `${used} / ${format.tokens(window)}`
      : `${used} / ${format.tokens(window)} · ${format.percent(percent)}`;
  const label =
    tokens === null
      ? l10n.t("Context: usage unknown until the next response, window {0} tokens", format.integer(window))
      : l10n.t(
          "Context: {0} of {1} tokens used ({2})",
          format.integer(tokens),
          format.integer(window),
          format.percent(percent ?? 0),
        );
  const fill = percent === null ? 0 : Math.max(0, Math.min(100, percent));

  return (
    <Popover.Root>
      <Popover.Trigger
        render={
          // The accessible name is the visible text after a hidden "Context" (WCAG 2.5.3, label in name); the full
          // sentence is the title, which becomes the description.
          <button type="button" className="pia-meter" data-tone={tone} title={label}>
            {tone === "error" && <Codicon name="warning" />}
            <span className="pia-meter__bar" aria-hidden="true">
              <span className="pia-meter__fill" style={{ width: `${fill}%` }} />
            </span>
            <span className="pia-sr-only">{l10n.t("Context")} </span>
            <span className="pia-meter__text">{text}</span>
          </button>
        }
      />
      <Popover.Popup side="top" align="end" className="pia-meter-popover">
        <Details />
      </Popover.Popup>
    </Popover.Root>
  );
}
