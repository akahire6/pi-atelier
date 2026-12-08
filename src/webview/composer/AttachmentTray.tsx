// The attachment tray (design §9): chips from `snapshot.tray`, which the host owns. `on` chips go with the next
// message (× removes them); `suggested` chips are dimmed with a `+` and turn on when clicked. Every chip shows its
// estimated token cost in the tooltip, because context is scarce on local models; the same text is the chip's
// description for screen readers (`aria-describedby`), since a tooltip is not read.

import type { AttachmentVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, useId } from "react";
import { useFormat, useRequest, useSend, useSnapshot } from "../platform";
import { Codicon, cx, IconButton, Tooltip } from "../ui";
import { attachmentIcon } from "./labels";

function chipTooltip(chip: AttachmentVM, tokens: string | null, noVision: boolean): string {
  const lines: string[] = [];
  lines.push(chip.detail ?? chip.label);
  if (tokens) lines.push(l10n.t("≈{0} tokens", tokens));
  if (chip.state === "suggested") lines.push(l10n.t("Suggested: not sent unless you add it"));
  else if (chip.origin === "auto") lines.push(l10n.t("Added from the editor"));
  if (!chip.inline && (chip.kind === "file" || chip.kind === "folder")) {
    lines.push(l10n.t("Sent as a path; Pi reads the content when it needs it"));
  }
  if (noVision) lines.push(l10n.t("The current model cannot read images."));
  return lines.join("\n");
}

const Chip = memo(function Chip({ chip, noVision }: { chip: AttachmentVM; noVision: boolean }) {
  const request = useRequest();
  const send = useSend();
  const format = useFormat();
  const tokens = chip.estTokens !== undefined ? format.tokens(chip.estTokens) : null;
  const suggested = chip.state === "suggested";
  const warn = noVision && chip.kind === "image";
  const remove = () => void request({ kind: "attach.remove", id: chip.id }).catch(() => {});
  const descriptionId = useId();
  const description = chipTooltip(chip, tokens, warn);

  const main = suggested ? (
    <button
      type="button"
      className="pia-chip__main"
      aria-label={l10n.t("Add {0} to the message", chip.label)}
      aria-describedby={descriptionId}
      onClick={() => void request({ kind: "attach.set", id: chip.id, state: "on" }).catch(() => {})}
    >
      <Codicon name="add" />
      <Codicon name={attachmentIcon(chip.kind)} />
      <span className="pia-chip__label">{chip.label}</span>
    </button>
  ) : chip.path ? (
    <button
      type="button"
      className="pia-chip__main"
      aria-label={l10n.t("Open {0}", chip.detail ?? chip.label)}
      aria-describedby={descriptionId}
      onClick={() =>
        send({
          kind: "open.file",
          path: chip.path ?? "",
          ...(chip.range ? { line: chip.range.start, endLine: chip.range.end } : {}),
        })
      }
    >
      <Codicon name={warn ? "warning" : attachmentIcon(chip.kind)} />
      <span className="pia-chip__label">{chip.label}</span>
    </button>
  ) : (
    <span className="pia-chip__main">
      <Codicon name={warn ? "warning" : attachmentIcon(chip.kind)} />
      <span className="pia-chip__label">{chip.label}</span>
    </span>
  );

  return (
    <li
      className={cx("pia-chip", suggested && "is-suggested", warn && "is-warning")}
      data-kind={chip.kind}
      data-state={chip.state}
    >
      <Tooltip content={<span className="pia-chip__tooltip">{description}</span>}>{main}</Tooltip>
      <span id={descriptionId} className="pia-sr-only">
        {description}
      </span>
      <IconButton
        icon="close"
        className="pia-chip__remove"
        label={suggested ? l10n.t("Dismiss suggestion {0}", chip.label) : l10n.t("Remove {0}", chip.label)}
        tooltip={false}
        onClick={remove}
      />
    </li>
  );
});

export function AttachmentTray() {
  const tray = useSnapshot((s) => s.tray);
  const noVision = useSnapshot((s) => s.model !== null && !s.model.vision);
  if (tray.length === 0) return null;
  return (
    <ul className="pia-tray" aria-label={l10n.t("Attachments")}>
      {tray.map((chip) => (
        <Chip key={chip.id} chip={chip} noVision={noVision} />
      ))}
    </ul>
  );
}
