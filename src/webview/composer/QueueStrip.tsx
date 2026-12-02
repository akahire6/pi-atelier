// The queue strip (design §9): messages waiting while the agent runs. Steering messages are delivered at the next
// opportunity in the current run, follow-ups after it finishes. Each can be edited (`queue.edit`) or removed
// (`queue.remove`); the host may deliver an item while it is being edited, which simply ends the edit.

import type { QueuedVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, useMemo, useState } from "react";
import { createCompositionGuard, matchesChord, useHostInfo, useRequest, useShallow, useSnapshot } from "../platform";
import { Badge, Button, IconButton, TextArea } from "../ui";

type Lane = "steering" | "followUp";

function QueueItem({ item, lane }: { item: QueuedVM; lane: Lane }) {
  const request = useRequest();
  const { platform } = useHostInfo();
  const [editing, setEditing] = useState<string | null>(null);
  const guard = useMemo(() => createCompositionGuard(), []);

  const save = () => {
    if (editing === null) return;
    const text = editing.trim();
    setEditing(null);
    if (text === "") void request({ kind: "queue.remove", id: item.id }).catch(() => {});
    else if (text !== item.text) void request({ kind: "queue.edit", id: item.id, text }).catch(() => {});
  };

  const kindLabel =
    lane === "steering"
      ? l10n.t({ message: "Steer", comment: ["A queued message delivered during the current run"] })
      : l10n.t({ message: "Follow-up", comment: ["A queued message delivered after the current run"] });

  return (
    <li className="pia-queue__item" data-lane={lane}>
      <Badge
        tone={lane === "steering" ? "info" : "outline"}
        icon={lane === "steering" ? "arrow-small-right" : "clock"}
        title={
          lane === "steering"
            ? l10n.t("Delivered at the next opportunity in this run")
            : l10n.t("Delivered after this run finishes")
        }
      >
        {kindLabel}
      </Badge>
      {editing === null ? (
        <>
          <span className="pia-queue__text pia-prose" title={item.text}>
            {item.text}
          </span>
          {item.images.length > 0 && (
            <Badge tone="outline" icon="file-media">
              {item.images.length}
            </Badge>
          )}
          <IconButton icon="edit" label={l10n.t("Edit queued message")} onClick={() => setEditing(item.text)} />
          <IconButton
            icon="close"
            label={l10n.t("Remove queued message")}
            onClick={() => void request({ kind: "queue.remove", id: item.id }).catch(() => {})}
          />
        </>
      ) : (
        <div className="pia-queue__edit">
          <TextArea
            className="pia-queue__field"
            aria-label={l10n.t("Edit queued message")}
            value={editing}
            rows={2}
            autoFocus
            onChange={(event) => setEditing(event.target.value)}
            onCompositionStart={guard.onCompositionStart}
            onCompositionEnd={guard.onCompositionEnd}
            onKeyDown={(event) => {
              if (guard.isComposing(event)) {
                if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
                return;
              }
              if (matchesChord(event, ["enter", "mod+enter"], platform)) {
                event.preventDefault();
                save();
              } else if (matchesChord(event, "escape", platform)) {
                event.preventDefault();
                event.stopPropagation();
                setEditing(null);
              }
            }}
          />
          <div className="pia-queue__edit-actions">
            <Button size="sm" variant="primary" onClick={save}>
              {l10n.t("Save")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
              {l10n.t("Cancel")}
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

export const QueueStrip = memo(function QueueStrip() {
  const { steering, followUp } = useSnapshot(
    useShallow((s) => ({ steering: s.queue.steering, followUp: s.queue.followUp })),
  );
  if (steering.length === 0 && followUp.length === 0) return null;
  return (
    <section className="pia-queue" aria-label={l10n.t("Queued messages")}>
      <ul className="pia-queue__list">
        {steering.map((item) => (
          <QueueItem key={item.id} item={item} lane="steering" />
        ))}
        {followUp.map((item) => (
          <QueueItem key={item.id} item={item} lane="followUp" />
        ))}
      </ul>
    </section>
  );
});
