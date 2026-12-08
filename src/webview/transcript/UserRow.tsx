// A user message (design §6.1, §7.1): the typed text, the attachment chips, the "sent text" toggle (exactly what the
// model received after attachments were expanded), the branch pager ‹2/3›, and the hover / focus actions: copy, fork,
// rewind (code / conversation / both) and label. Actions send intents; the host may answer "not available yet".

import type { RewindTarget } from "@shared/protocol/intents";
import type { AttachmentVM, UserRowVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, useCallback, useId, useState } from "react";
import { useExpanded, useRequest, useSend, useSnapshot } from "../platform";
import { Badge, Button, Codicon, IconButton, Menu, Popover, TextInput } from "../ui";
import { useTranscriptView } from "./context";
import { attachmentIcon, attachmentKindName } from "./labels";
import { RowMeta, type RowPosition, RowShell } from "./RowShell";

function Chip({ attachment }: { attachment: AttachmentVM }) {
  const send = useSend();
  const { format } = useTranscriptView();
  const path = attachment.path;
  const tokens = attachment.estTokens !== undefined ? l10n.t("≈{0} tok", format.tokens(attachment.estTokens)) : null;
  const title = [attachmentKindName(attachment.kind), attachment.detail ?? path, tokens].filter(Boolean).join(" · ");
  const content = (
    <>
      <Codicon name={attachmentIcon(attachment.kind)} />
      <span className="pia-chip__label">{attachment.label}</span>
      {tokens && <span className="pia-chip__meta">{tokens}</span>}
    </>
  );
  if (!path || attachment.kind === "image" || attachment.kind === "terminal") {
    return (
      <span className="pia-chip" title={title}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="pia-chip"
      title={title}
      onClick={() =>
        send({
          kind: "open.file",
          path,
          ...(attachment.range ? { line: attachment.range.start, endLine: attachment.range.end } : {}),
        })
      }
    >
      {content}
    </button>
  );
}

/**
 * Rewind, fork, switching branches and labels need an idle agent: the host refuses them during a run. While one runs
 * their controls stay visible and focusable but are `aria-disabled`, and say why (tooltip and description).
 */
function useBlockedByRun(): { blocked: boolean; reason: string; reasonId: string } {
  const blocked = useSnapshot((s) => s.run.phase !== "idle");
  return { blocked, reason: l10n.t("Not possible while the agent is running."), reasonId: useId() };
}

/** Props for a control that a run blocks: no action, the reason as tooltip and description. */
function blockedProps(label: string, block: ReturnType<typeof useBlockedByRun>) {
  return block.blocked
    ? {
        "aria-disabled": true,
        "aria-describedby": block.reasonId,
        tooltip: `${label}\n${block.reason}`,
        "data-blocked": "",
      }
    : {};
}

function BlockedReason({ block }: { block: ReturnType<typeof useBlockedByRun> }) {
  return block.blocked ? (
    <span id={block.reasonId} className="pia-sr-only">
      {block.reason}
    </span>
  ) : null;
}

function BranchPager({ row }: { row: UserRowVM }) {
  const request = useRequest();
  const block = useBlockedByRun();
  const branch = row.branch;
  if (!branch || branch.count < 2) return null;
  const go = (index: number) => {
    if (block.blocked) return;
    void request({ kind: "branch.switch", rowId: row.id, index }).catch(() => {});
  };
  const previous = l10n.t("Previous branch");
  const next = l10n.t("Next branch");
  return (
    <span className="pia-pager">
      <IconButton
        icon="chevron-left"
        label={previous}
        disabled={branch.index <= 1}
        {...blockedProps(previous, block)}
        onClick={() => go(branch.index - 1)}
      />
      <span className="pia-pager__text" role="img" aria-label={l10n.t("Branch {0} of {1}", branch.index, branch.count)}>
        {`${branch.index}/${branch.count}`}
      </span>
      <IconButton
        icon="chevron-right"
        label={next}
        disabled={branch.index >= branch.count}
        {...blockedProps(next, block)}
        onClick={() => go(branch.index + 1)}
      />
      <BlockedReason block={block} />
    </span>
  );
}

function LabelEditor({ row, block }: { row: UserRowVM; block: ReturnType<typeof useBlockedByRun> }) {
  const send = useSend();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(row.label ?? "");
  const save = (label: string | null) => {
    send({ kind: "label.set", rowId: row.id, label: label?.trim() ? label.trim() : null });
    setOpen(false);
  };
  const label = l10n.t("Set label");
  if (block.blocked) return <IconButton icon="tag" label={label} {...blockedProps(label, block)} />;
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setValue(row.label ?? "");
      }}
    >
      <Popover.Trigger render={<IconButton icon="tag" label={label} />} />
      <Popover.Popup side="bottom" align="end">
        <Popover.Title>{l10n.t("Label this message")}</Popover.Title>
        <form
          className="pia-label-form"
          onSubmit={(event) => {
            event.preventDefault();
            save(value);
          }}
        >
          <TextInput
            aria-label={l10n.t("Label")}
            value={value}
            maxLength={120}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" size="sm" variant="primary">
            {l10n.t("Save")}
          </Button>
          {row.label && (
            <Button size="sm" onClick={() => save(null)}>
              {l10n.t("Remove")}
            </Button>
          )}
        </form>
      </Popover.Popup>
    </Popover.Root>
  );
}

function RewindMenu({ row, block }: { row: UserRowVM; block: ReturnType<typeof useBlockedByRun> }) {
  const request = useRequest();
  const { format } = useTranscriptView();
  const rewind = (what: RewindTarget) => {
    void request({ kind: "rewind", rowId: row.id, what }).catch(() => {});
  };
  const checkpoint = row.checkpoint;
  const files = checkpoint?.files ?? 0;
  let codeHint = l10n.t("No file changes recorded after this message");
  if (checkpoint)
    codeHint = files === 1 ? l10n.t("Restores 1 file") : l10n.t("Restores {0} files", format.integer(files));
  if (checkpoint?.incomplete) codeHint = l10n.t("{0}. Changes made by shell commands cannot be rewound.", codeHint);
  const label = l10n.t("Rewind");
  if (block.blocked) return <IconButton icon="discard" label={label} {...blockedProps(label, block)} />;
  return (
    <Menu.Root>
      <Menu.Trigger render={<IconButton icon="discard" label={label} />} />
      <Menu.Popup align="end">
        <Menu.Item icon="file-code" description={codeHint} disabled={!checkpoint} onClick={() => rewind("code")}>
          {l10n.t("Restore code")}
        </Menu.Item>
        <Menu.Item
          icon="comment-discussion"
          description={l10n.t("Continue from just before this message")}
          onClick={() => rewind("conversation")}
        >
          {l10n.t("Rewind conversation")}
        </Menu.Item>
        <Menu.Item icon="history" disabled={!checkpoint} onClick={() => rewind("both")}>
          {l10n.t("Restore code and conversation")}
        </Menu.Item>
      </Menu.Popup>
    </Menu.Root>
  );
}

function viaBadge(via: UserRowVM["via"]) {
  switch (via) {
    case "steer":
      return (
        <Badge tone="info" icon="debug-step-into">
          {l10n.t("Steered")}
        </Badge>
      );
    case "followUp":
      return (
        <Badge tone="outline" icon="debug-step-over">
          {l10n.t("Follow-up")}
        </Badge>
      );
    default:
      return null;
  }
}

/** Copy, fork, rewind and label. Mounted only once the row is armed, so idle rows do not watch the run. */
function RowActions({ row }: { row: UserRowVM }) {
  const send = useSend();
  const request = useRequest();
  const block = useBlockedByRun();
  const fork = l10n.t("Fork from here");
  return (
    <>
      <IconButton icon="copy" label={l10n.t("Copy message")} onClick={() => send({ kind: "copy", text: row.text })} />
      <IconButton
        icon="repo-forked"
        label={fork}
        {...blockedProps(fork, block)}
        onClick={() => {
          if (!block.blocked) void request({ kind: "fork", rowId: row.id }).catch(() => {});
        }}
      />
      <RewindMenu row={row} block={block} />
      <LabelEditor row={row} block={block} />
      <BlockedReason block={block} />
    </>
  );
}

export const UserRow = memo(function UserRow({ row, position }: { row: UserRowVM; position: RowPosition }) {
  const differs = row.sentText !== row.text;
  const [showSent, setShowSent] = useExpanded(`${row.id}:sent`, false);
  // The actions (with their tooltip, menu and popover roots) mount the first time the row is hovered or focused, or
  // when it is the feed's tab stop: thousands of idle copies cost more heap than the rest of the row (benchmark).
  const [armed, setArmed] = useState(false);
  const arm = useCallback(() => setArmed(true), []);
  const showActions = armed || position.active;
  const { showTimestamps } = useTranscriptView();
  const hasHead =
    row.via !== "prompt" ||
    Boolean(row.label) ||
    (showTimestamps && row.ts !== undefined) ||
    (row.branch !== undefined && row.branch.count > 1);
  // In the header when there is one; otherwise floating over the top-right corner of the message.
  const actions = (
    <span className={hasHead ? "pia-row__actions" : "pia-row__actions pia-user__actions--float"}>
      {showActions && <RowActions row={row} />}
    </span>
  );

  return (
    <RowShell row={row} position={position} className="pia-row--user" onArm={showActions ? undefined : arm}>
      <div className="pia-user">
        {hasHead ? (
          <div className="pia-user__head">
            {viaBadge(row.via)}
            <RowMeta row={row} />
            <span className="pia-row__spacer" />
            <BranchPager row={row} />
            {actions}
          </div>
        ) : (
          actions
        )}
        <div className="pia-user__text pia-prose">{row.text}</div>
        {row.attachments.length > 0 && (
          <ul className="pia-chips" aria-label={l10n.t("Attachments")}>
            {row.attachments.map((attachment) => (
              <li key={attachment.id}>
                <Chip attachment={attachment} />
              </li>
            ))}
          </ul>
        )}
        {differs && (
          <>
            <button
              type="button"
              className="pia-link pia-user__sent-toggle"
              aria-expanded={showSent}
              onClick={() => setShowSent(!showSent)}
            >
              <Codicon name={showSent ? "eye-closed" : "eye"} />
              {showSent ? l10n.t("Hide what was sent") : l10n.t("Show what was sent to the model")}
            </button>
            {showSent && <pre className="pia-user__sent pia-mono">{row.sentText}</pre>}
          </>
        )}
      </div>
    </RowShell>
  );
});
