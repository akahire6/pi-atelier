// The composer (design §9, wireframe §6.1): queue strip, attachment tray, the editor, and the controls row
// (mode picker from lane 8, model picker, thinking level picker, send / stop). `ContextMeter` is the footer slot.
//
//   ┌ Queue: [Steer] also fix the tests [edit][×]   [Follow-up] PR text … ┐
//   │ ┌──────────────────────────────────────────────────────────────┐   │
//   │ │ [auth.ts ×] [image1 ×]  (+ session.ts)                        │   │  tray
//   │ │ Message Pi (@ to mention a file, / for commands, ! for shell) │   │  editor
//   │ └──────────────────────────────────────────────────────────────┘   │
//   │ [Ask ▾] [● qwen3-coder ▾] [Medium ▾]                    [send] [Stop] │  controls
//   └─────────────────────────────────────────────────────────────────────┘

import * as l10n from "@vscode/l10n";
import { memo, type ReactNode } from "react";
import { characterCount, useConfig, useFormat, useLocalActions, useLocalUi, useSnapshot } from "../platform";
import { Button, Codicon, IconButton } from "../ui";
import { AttachmentTray } from "./AttachmentTray";
import { type ComposerActions, useComposerActions } from "./actions";
import { EditorBox } from "./EditorBox";
import { ModelPicker } from "./ModelPicker";
import { QueueStrip } from "./QueueStrip";
import { ThinkingPicker } from "./ThinkingPicker";
import { leadingShell } from "./text";
import "./composer.css";

export { ContextMeter } from "./ContextMeter";

export interface ComposerProps {
  /** False while sending is impossible (not connected, blocking onboarding, switching session). Typing stays allowed. */
  canSend: boolean;
  /** Lane 8's `<ModePicker/>`, to place at the start of the controls row under the editor. */
  modePicker: ReactNode;
}

const SendControls = memo(function SendControls({ canSend, actions }: { canSend: boolean; actions: ComposerActions }) {
  const hasText = useLocalUi((l) => l.draft.text.trim() !== "");
  const shell = useLocalUi((l) => leadingShell(l.draft.text) !== null);
  const running = useSnapshot((s) => s.run.phase !== "idle");
  const sendKey = useConfig((c) => c.sendKey);
  const enterWhileStreaming = useConfig((c) => c.enterWhileStreaming);
  const chord = sendKey === "enter" ? "enter" : "mod+enter";

  const sendLabel = shell
    ? l10n.t("Run the shell command")
    : !running
      ? l10n.t("Send")
      : enterWhileStreaming === "steer"
        ? l10n.t("Steer: deliver during this run")
        : l10n.t("Follow-up: deliver after this run");
  const disabledReason = !canSend ? l10n.t("Pi is not ready yet.") : null;

  return (
    <div className="pia-composer__send">
      {(!running || hasText) && (
        <IconButton
          icon={shell ? "terminal" : "send"}
          variant={running ? "ghost" : "primary"}
          size="md"
          className="pia-composer__send-button"
          label={sendLabel}
          tooltip={disabledReason ?? sendLabel}
          shortcut={chord}
          disabled={!canSend || !hasText}
          onClick={() => actions.submit("primary")}
        />
      )}
      {running && (
        <Button
          variant="secondary"
          size="sm"
          icon="debug-stop"
          className="pia-composer__stop"
          title={l10n.t("Stop the agent (Esc in an empty message)")}
          onClick={actions.stop}
        >
          {l10n.t("Stop")}
        </Button>
      )}
    </div>
  );
});

/**
 * The text a host `setDraft` replaced (a rewind, a returned queue item, an extension) is kept until the user restores
 * or discards it: the undo toast is not the only way back.
 */
const StashedDraft = memo(function StashedDraft() {
  const stashed = useLocalUi((l) => l.stashedDraft);
  const local = useLocalActions();
  const format = useFormat();
  if (!stashed) return null;
  const preview = stashed.text.replace(/\s+/g, " ").trim();
  return (
    <div className="pia-composer__stash">
      <Codicon name="history" className="pia-composer__stash-icon" />
      <span className="pia-composer__stash-text">
        {l10n.t("Replaced text kept ({0}):", characterCount(stashed.text.length, format))}{" "}
        <span className="pia-muted pia-composer__stash-preview">{preview}</span>
      </span>
      <Button size="sm" variant="ghost" icon="discard" onClick={() => local.restoreStashedDraft()}>
        {l10n.t("Restore")}
      </Button>
      <IconButton
        icon="close"
        label={l10n.t("Discard the replaced text")}
        onClick={() => local.discardStashedDraft()}
      />
    </div>
  );
});

/** Region: queue strip, attachment tray, editor, and the controls row (mode / model / thinking pickers, send / stop). */
export function Composer({ canSend, modePicker }: ComposerProps) {
  const actions = useComposerActions(canSend);
  return (
    <section className="pia-composer" aria-label={l10n.t("Message composer")}>
      <QueueStrip />
      <StashedDraft />
      <div className="pia-composer__frame">
        <AttachmentTray />
        <EditorBox canSend={canSend} actions={actions} />
      </div>
      <div className="pia-composer__controls">
        <div className="pia-composer__pickers">
          {modePicker && <span className="pia-composer__mode">{modePicker}</span>}
          <ModelPicker />
          <ThinkingPicker />
        </div>
        <SendControls canSend={canSend} actions={actions} />
      </div>
    </section>
  );
}
