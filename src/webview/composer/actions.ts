// What the composer does when the user sends, stops or attaches. The callbacks read the store at call time (no
// subscriptions), so the editor can call them on every key without re-rendering on unrelated changes.
//
// Send semantics (design §9, Pi's interactive mode):
//   idle                       → `send` with `auto`
//   running, send key          → `send` with `config.enterWhileStreaming` (steer by default)
//   running, Alt+send key      → `send` with the other delivery (follow-up by default)
//   `!cmd` / `!!cmd`           → `bash` (`!!` excludes the output from the context)
//   `/builtin args`            → `slash.run`; Pi's commands (extensions, prompts, skills) are sent as text with `send`
//   `/command` that Pi's terminal UI owns (`supported: false`) → not sent; offer `open.terminal`
// The draft is cleared at once (the one optimistic update) and put back if the host rejects the intent (not when
// the request only timed out: the host may still be running it).

import type { Intent, SendDelivery } from "@shared/protocol/intents";
import * as l10n from "@vscode/l10n";
import { useMemo } from "react";
import { isRequestError, usePlatform } from "../platform";
import { checkImage, readBase64 } from "./images";
import { classifyDraft } from "./text";

/** primary — the send key; alternate — Alt + the send key (the other delivery while running). */
export type SendChoice = "primary" | "alternate";

export interface ComposerActions {
  /** Sends `text` (or the current draft). Returns true when something was sent and the draft cleared. */
  submit(choice: SendChoice, text?: string): boolean;
  /** Esc in an empty composer: stops the run (or the user's shell command). Returns true when it did something. */
  escape(): boolean;
  stop(): void;
  /** Attaches pasted / dropped images, warning first when the model cannot read images. */
  attachImages(files: readonly File[]): void;
}

export function deliveryFor(
  choice: SendChoice,
  running: boolean,
  enterWhileStreaming: "steer" | "followUp",
): SendDelivery {
  if (!running) return "auto";
  if (choice === "primary") return enterWhileStreaming;
  return enterWhileStreaming === "steer" ? "followUp" : "steer";
}

export function useComposerActions(canSend: boolean): ComposerActions {
  const platform = usePlatform();

  return useMemo<ComposerActions>(() => {
    const { store, local, toasts } = platform;

    const run = (intent: Intent, sentText: string) => {
      platform.request(intent).catch((error: unknown) => {
        // The host refused: give the text back unless the user already typed something new. Not after a timeout:
        // the host may still be running it, and the restored text would invite sending it twice.
        if (isRequestError(error) && (error.code === "disposed" || error.code === "timeout")) return;
        if (store.getState().local.draft.text === "") local.setDraft(sentText);
      });
    };

    const submit: ComposerActions["submit"] = (choice, text) => {
      if (!canSend) return false;
      const state = store.getState();
      const raw = text ?? state.local.draft.text;
      const submission = classifyDraft(raw);
      const running = state.snapshot.run.phase !== "idle";
      switch (submission.kind) {
        case "empty":
          return false;
        case "bash":
          local.setDraft("");
          run({ kind: "bash", command: submission.command, excludeFromContext: submission.excludeFromContext }, raw);
          return true;
        case "command": {
          const command = state.snapshot.commands.find((c) => c.name === submission.name);
          if (command && !command.supported) {
            toasts.show({
              level: "info",
              title: l10n.t("/{0} only works in Pi's terminal.", command.name),
              action: { label: l10n.t("Open in terminal"), run: () => platform.send({ kind: "open.terminal" }) },
            });
            return false;
          }
          local.setDraft("");
          if (command?.source === "builtin") {
            run({ kind: "slash.run", name: command.name, ...(submission.args ? { args: submission.args } : {}) }, raw);
          } else {
            // Pi executes extension commands, prompt templates and skills itself; unknown names are plain text to Pi.
            const delivery = deliveryFor(choice, running, state.config.enterWhileStreaming);
            run({ kind: "send", text: submission.text, delivery }, raw);
          }
          return true;
        }
        case "text": {
          local.setDraft("");
          const delivery = deliveryFor(choice, running, state.config.enterWhileStreaming);
          run({ kind: "send", text: submission.text, delivery }, raw);
          return true;
        }
      }
    };

    const stop = () => platform.send({ kind: "abort" });

    const onEscape: ComposerActions["escape"] = () => {
      const snapshot = store.getState().snapshot;
      // Approvals and dialogs own Esc (deny / cancel) on their cards in the dock; never abort the whole run under them.
      // The dock points at itself when Esc reaches it from here.
      if (snapshot.approvals.length > 0 || snapshot.dialogs.length > 0) return false;
      if (snapshot.run.phase !== "idle") {
        stop();
        return true;
      }
      for (let i = snapshot.rows.length - 1; i >= 0 && i >= snapshot.rows.length - 20; i--) {
        const row = snapshot.rows[i];
        if (row?.kind === "userBash" && row.running) {
          platform.send({ kind: "bash.abort" });
          return true;
        }
      }
      return false;
    };

    const addImage = async (file: File) => {
      try {
        const dataBase64 = await readBase64(file);
        await platform.request(
          {
            kind: "attach.addImage",
            mime: file.type,
            dataBase64,
            ...(file.name ? { name: file.name.slice(0, 200) } : {}),
          },
          { toast: false },
        );
      } catch {
        toasts.show({ level: "error", title: l10n.t("Could not attach the image.") });
      }
    };

    const attachImages: ComposerActions["attachImages"] = (files) => {
      for (const file of files) {
        const check = checkImage(file);
        if (check === "unsupported") {
          toasts.show({ level: "warning", title: l10n.t("Only PNG, JPEG, GIF and WebP images can be attached.") });
          continue;
        }
        if (check === "tooLarge") {
          toasts.show({ level: "warning", title: l10n.t("The image is larger than 10 MB and was not attached.") });
          continue;
        }
        const model = store.getState().snapshot.model;
        if (model && !model.vision) {
          toasts.show({
            level: "warning",
            title: l10n.t("{0} cannot read images. Attach the image anyway?", model.name ?? model.id),
            action: { label: l10n.t("Attach anyway"), run: () => void addImage(file) },
          });
          continue;
        }
        void addImage(file);
      }
    };

    return { submit, escape: onEscape, stop, attachImages };
  }, [platform, canSend]);
}
