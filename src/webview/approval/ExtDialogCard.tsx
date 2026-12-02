// A dialog requested by a Pi extension (design §11): select / confirm / input / editor as an inline card in the
// dock. A deadline shows a countdown; once it passes Pi has already applied its default, so the card says so,
// disables its controls and only offers Dismiss (`dialog.cancel`). Titles, options and messages are raw extension
// text and are never translated.

import type { Intent } from "@shared/protocol/intents";
import type { ExtDialogVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useId, useMemo, useState } from "react";
import {
  createCompositionGuard,
  isTextEntryTarget,
  matchesChord,
  useHostInfo,
  useNow,
  useRequest,
  useSend,
} from "../platform";
import { Button, Codicon, TextArea, TextInput } from "../ui";
import { selectOptionKey } from "./keys";

/** True once the dialog can no longer be answered: the host marked it, or its deadline passed on our clock. */
export function isDialogExpired(dialog: ExtDialogVM, now: number): boolean {
  return dialog.expired === true || (dialog.deadline !== undefined && now >= dialog.deadline);
}

export function ExtDialogCard({ dialog }: { dialog: ExtDialogVM }) {
  const request = useRequest();
  const send = useSend();
  const { platform } = useHostInfo();
  const guard = useMemo(() => createCompositionGuard(), []);
  const titleId = useId();
  const now = useNow(1000, dialog.deadline !== undefined && dialog.expired !== true);
  const expired = isDialogExpired(dialog, now);
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState(() => (dialog.method === "editor" ? (dialog.prefill ?? "") : ""));
  const disabled = busy || expired;

  const answer = (intent: Intent) => {
    if (busy) return;
    setBusy(true);
    request(intent).catch(() => setBusy(false));
  };
  const submitText = () => {
    if (!disabled) answer({ kind: "dialog.value", id: dialog.id, value });
  };
  const cancel = () => answer({ kind: "dialog.cancel", id: dialog.id });

  const seconds = dialog.deadline === undefined ? null : Math.max(0, Math.ceil((dialog.deadline - now) / 1000));

  return (
    <section
      className="pia-dialog"
      aria-labelledby={titleId}
      data-method={dialog.method}
      {...(expired ? { "data-expired": "" } : {})}
      onKeyDown={(event) => {
        if (dialog.method !== "select" || disabled || isTextEntryTarget(event.target)) return;
        const index = selectOptionKey(event, platform, dialog.options.length);
        const option = index === null ? undefined : dialog.options[index];
        if (option === undefined) return;
        event.preventDefault();
        answer({ kind: "dialog.value", id: dialog.id, value: option });
      }}
    >
      <div className="pia-dialog__head">
        <Codicon name="question" />
        <span className="pia-muted">{l10n.t("A Pi extension asks")}</span>
        {expired ? (
          <span className="pia-dialog__expired" role="status">
            <Codicon name="watch" />
            {l10n.t("Expired: Pi applied its default.")}
          </span>
        ) : (
          seconds !== null && (
            <span className="pia-dialog__countdown" aria-hidden="true">
              <Codicon name="watch" />
              {l10n.t("Pi uses its default in {0} s", seconds)}
            </span>
          )
        )}
      </div>
      <h2 id={titleId} className="pia-dialog__title pia-prose">
        {dialog.title}
      </h2>

      {dialog.method === "select" && (
        // biome-ignore lint/a11y/useSemanticElements: a list of answer buttons, not a form fieldset
        <div className="pia-dialog__options" role="group" aria-labelledby={titleId}>
          {dialog.options.map((option, index) => (
            <Button
              // Options are positional (an extension may repeat a label).
              // biome-ignore lint/suspicious/noArrayIndexKey: positional options
              key={index}
              disabled={disabled}
              {...(index < 9 ? { shortcut: String(index + 1) } : {})}
              {...(index === 0 && !expired ? { "data-dock-focus": "" } : {})}
              onClick={() => answer({ kind: "dialog.value", id: dialog.id, value: option })}
            >
              {option}
            </Button>
          ))}
        </div>
      )}

      {dialog.method === "confirm" && (
        <>
          <p className="pia-dialog__message pia-prose">{dialog.message}</p>
          <div className="pia-dialog__actions">
            <Button
              variant="primary"
              disabled={disabled}
              {...(expired ? {} : { "data-dock-focus": "" })}
              onClick={() => answer({ kind: "dialog.confirm", id: dialog.id, confirmed: true })}
            >
              {l10n.t("Yes")}
            </Button>
            <Button
              disabled={disabled}
              onClick={() => answer({ kind: "dialog.confirm", id: dialog.id, confirmed: false })}
            >
              {l10n.t("No")}
            </Button>
          </div>
        </>
      )}

      {dialog.method === "input" && (
        <div className="pia-dialog__field">
          <TextInput
            value={value}
            disabled={disabled}
            aria-labelledby={titleId}
            {...(dialog.placeholder ? { placeholder: dialog.placeholder } : {})}
            {...(expired ? {} : { "data-dock-focus": "" })}
            onChange={(event) => setValue(event.currentTarget.value)}
            onCompositionStart={guard.onCompositionStart}
            onCompositionEnd={guard.onCompositionEnd}
            onKeyDown={(event) => {
              if (guard.isComposing(event)) {
                if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
                return;
              }
              if (matchesChord(event, "enter", platform)) {
                event.preventDefault();
                submitText();
              }
            }}
          />
        </div>
      )}

      {dialog.method === "editor" && (
        <div className="pia-dialog__field">
          <TextArea
            rows={6}
            value={value}
            disabled={disabled}
            className="pia-mono"
            aria-labelledby={titleId}
            {...(expired ? {} : { "data-dock-focus": "" })}
            onChange={(event) => setValue(event.currentTarget.value)}
            onCompositionStart={guard.onCompositionStart}
            onCompositionEnd={guard.onCompositionEnd}
            onKeyDown={(event) => {
              if (guard.isComposing(event)) return;
              if (matchesChord(event, "mod+enter", platform)) {
                event.preventDefault();
                submitText();
              }
            }}
          />
        </div>
      )}

      <div className="pia-dialog__actions">
        {(dialog.method === "input" || dialog.method === "editor") && (
          <Button
            variant="primary"
            disabled={disabled}
            {...(dialog.method === "editor" ? { shortcut: "mod+enter" } : {})}
            onClick={submitText}
          >
            {l10n.t("Submit")}
          </Button>
        )}
        {dialog.method === "editor" && (
          <Button
            variant="ghost"
            icon="go-to-file"
            disabled={disabled}
            onClick={() => send({ kind: "dialog.openInEditor", id: dialog.id })}
          >
            {l10n.t("Open in editor")}
          </Button>
        )}
        {expired ? (
          <Button data-dock-focus="" disabled={busy} onClick={cancel}>
            {l10n.t("Dismiss")}
          </Button>
        ) : (
          <Button variant="ghost" disabled={busy} onClick={cancel}>
            {l10n.t("Cancel")}
          </Button>
        )}
      </div>
    </section>
  );
}
