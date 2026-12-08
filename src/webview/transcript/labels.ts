// Localized text for transcript codes. One literal `l10n.t` per case so the extractor finds every string (design §13).

import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol/common";
import type { AttachmentKind, CompactionRowVM, NoticeRowVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { modeLabel } from "../approval/labels";

/** The mode's name as the mode picker shows it (one source for a safety-relevant name). Unknown codes stay raw. */
export function modeName(mode: string): string {
  return (PERMISSION_MODES as readonly string[]).includes(mode) ? modeLabel(mode as PermissionMode) : mode;
}

function param(notice: NoticeRowVM, key: string): string {
  const value = notice.params?.[key];
  return value === undefined ? "" : String(value);
}

/** The localized sentence of a notice row. Its raw `text` is shown verbatim below it. */
export function noticeText(notice: NoticeRowVM): string {
  switch (notice.code) {
    case "modelChanged":
      return l10n.t("Model changed to {0}", param(notice, "model") || param(notice, "provider"));
    case "thinkingChanged":
      return l10n.t("Thinking level set to {0}", param(notice, "level"));
    case "modeChanged":
      return l10n.t("Approval mode changed to {0}", modeName(param(notice, "mode")));
    case "interrupted":
      return l10n.t("The run was interrupted.");
    case "extensionError":
      return l10n.t(
        "The Pi extension {0} failed while handling {1}.",
        param(notice, "extension"),
        param(notice, "event"),
      );
    case "forked":
      return l10n.t("This session was forked from {0}.", param(notice, "parent"));
    case "navigated":
      return l10n.t("Moved to another point in the session tree.");
    case "rewound": {
      const files = Number(notice.params?.files ?? 0);
      return files === 1
        ? l10n.t("Restored 1 file from a checkpoint.")
        : l10n.t("Restored {0} files from a checkpoint.", files);
    }
    case "bridgeMissing":
      return l10n.t("The approval bridge is not loaded, so tool calls cannot be gated.");
    case "loadFailed":
      return l10n.t("The conversation could not be loaded from Pi. What is shown may be incomplete or out of date.");
    case "incognitoRestarted":
      return l10n.t(
        "Pi started again. An incognito conversation lives only in Pi's memory, so it is gone: the model starts over.",
      );
    case "incognitoRestartSkipped":
      return l10n.t(
        "A settings change needs Pi to restart, which would end this incognito conversation. It applies to new chats; to use it here, run Restart Pi.",
      );
    case "notify":
      return l10n.t("Message from a Pi extension");
  }
}

export function noticeIcon(level: NoticeRowVM["level"]): string {
  switch (level) {
    case "error":
      return "error";
    case "warning":
      return "warning";
    default:
      return "info";
  }
}

export function compactionReason(reason: CompactionRowVM["reason"]): string {
  switch (reason) {
    case "manual":
      return l10n.t("manual");
    case "threshold":
      return l10n.t("context almost full");
    case "overflow":
      return l10n.t("context overflow");
  }
}

export function attachmentIcon(kind: AttachmentKind): string {
  switch (kind) {
    case "file":
      return "file";
    case "folder":
      return "folder";
    case "selection":
      return "selection";
    case "diagnostics":
      return "warning";
    case "image":
      return "file-media";
    case "terminal":
      return "terminal";
  }
}

export function attachmentKindName(kind: AttachmentKind): string {
  switch (kind) {
    case "file":
      return l10n.t("File");
    case "folder":
      return l10n.t("Folder");
    case "selection":
      return l10n.t("Selection");
    case "diagnostics":
      return l10n.t("Problems");
    case "image":
      return l10n.t("Image");
    case "terminal":
      return l10n.t("Terminal output");
  }
}
