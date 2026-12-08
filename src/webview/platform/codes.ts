// Localized text for the host codes the platform itself turns into UI: request failures and host toasts.
// Each case is a literal `l10n.t(...)` call so the extractor finds it (design §13).

import type { ToastVM } from "@shared/protocol/messages";
import * as l10n from "@vscode/l10n";
import { formatInteger, formatTokens } from "./format";
import type { RequestErrorCode } from "./requests";

/** What to tell the user when an intent failed. Never includes the raw `ReplyError.message`. */
export function requestErrorText(code: RequestErrorCode): string {
  switch (code) {
    case "invalid":
      return l10n.t("The request was not valid.");
    case "notReady":
      return l10n.t("Pi is not ready yet.");
    case "busy":
      return l10n.t("Not possible while the agent is running.");
    case "notFound":
      return l10n.t("That item no longer exists.");
    case "expired":
      return l10n.t("That request was already answered.");
    case "refused":
      return l10n.t("This action is not allowed here.");
    case "timeout":
      return l10n.t("The extension did not answer in time.");
    case "disposed":
      return l10n.t("The view was closed.");
    case "failed":
      return l10n.t("Something went wrong. See the Pi Atelier log for details.");
  }
}

/** Title and raw detail for a host toast (`{ type: "ui", action: { t: "toast" } }`). */
export function hostToastText(toast: ToastVM, locale = "en"): { title: string; detail?: string } {
  const detail = toast.text;
  const withDetail = (title: string) => (detail ? { title, detail } : { title });
  switch (toast.code) {
    case "extNotify":
      // The extension's own message is the content; there is no separate title.
      return { title: detail ?? l10n.t("Notification from a Pi extension") };
    case "draftReplaced":
      return withDetail(l10n.t("A Pi extension replaced your message. Your text was kept."));
    case "copied":
      return withDetail(l10n.t("Copied to the clipboard."));
    case "intentFailed": {
      const code = toast.params?.code;
      return withDetail(
        typeof code === "string" ? requestErrorText(code as RequestErrorCode) : requestErrorText("failed"),
      );
    }
    case "rewound": {
      const files = Number(toast.params?.files ?? 0);
      return withDetail(
        files === 1 ? l10n.t("Restored 1 file.") : l10n.t("Restored {0} files.", formatInteger(files, locale)),
      );
    }
    case "rewindConflicts": {
      const files = Number(toast.params?.files ?? 0);
      return withDetail(
        files === 1
          ? l10n.t("1 file changed outside the agent and was left alone.")
          : l10n.t("{0} files changed outside the agent and were left alone.", formatInteger(files, locale)),
      );
    }
    case "noVision":
      return withDetail(l10n.t("The current model cannot read images, so the image was not attached."));
    case "compacted": {
      const before = Number(toast.params?.before);
      const after = Number(toast.params?.after);
      if (Number.isFinite(before) && Number.isFinite(after)) {
        return withDetail(
          l10n.t(
            "Compacted: the earlier conversation is now a summary (about {0} → {1} tokens).",
            formatTokens(before, locale),
            formatTokens(after, locale),
          ),
        );
      }
      return withDetail(l10n.t("Compacted: the earlier conversation is now a summary."));
    }
    case "nothingToCompact":
      return withDetail(
        l10n.t("Nothing to compact yet: the conversation is shorter than the part Pi always keeps as it is."),
      );
    case undefined:
      return { title: detail ?? "" };
  }
}
