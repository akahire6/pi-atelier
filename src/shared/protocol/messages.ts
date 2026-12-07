// Message envelopes between the extension host and the chat webview (`postMessage` in both directions),
// and the init payload the host embeds in the webview's HTML.
//
// Startup and resync
//   1. The host renders the HTML with an `InitPayload` embedded as JSON in the element `INIT_ELEMENT_ID`
//      (see `serializeInit`). It is available synchronously, so the first paint is already localized and themed.
//   2. The webview restores its local state (draft, scroll anchor, expansion overrides) with `getState()`,
//      paints a skeleton, then posts `ready`.
//   3. The host always answers `ready` with a full `snapshot`. The webview replaces its model with it and
//      scrolls back to its saved anchor row (or to the bottom when that row is gone).
//   4. After that the host sends `deltas` batches. A batch is applied only when `batch.from` equals the
//      webview's `seq`; a batch whose `to` is not newer is dropped; anything else is a gap and the webview
//      posts `resync`, to which the host answers with a new `snapshot` (see `checkBatch` in delta.ts).
//   5. A batch or snapshot whose `sessionKey` differs from the current one means the view was rebound to
//      another session: a snapshot replaces everything, a stray batch is ignored.
//   6. A delta that does not apply cleanly (reported by `applyDelta`) is also answered with `resync`.
//   7. While the webview is hidden the host sends nothing (messages to a hidden webview are not delivered
//      reliably). When it becomes visible again the host sends a fresh `snapshot`.
//
// Requests and replies
//   An `intent` with a `reqId` is answered by exactly one `reply` carrying the same id. Intents without a
//   `reqId` are fire-and-forget; their effect is visible only through the snapshot / delta stream.

import type { DeltaBatch } from "@shared/protocol/delta";
import { type Intent, type ParseResult, parseIntent, type ReplyError } from "@shared/protocol/intents";
import { type ChatSnapshot, type RowId, UI_SCHEMA, type UiSchema } from "@shared/protocol/viewmodel";

// ---------------------------------------------------------------------------------------------
// Init payload
// ---------------------------------------------------------------------------------------------

/** Id of the `<script type="application/json">` element that holds the serialized `InitPayload`. */
export const INIT_ELEMENT_ID = "pia-init";

export type ThemeKind = "light" | "dark" | "hcDark" | "hcLight";
export type Platform = "mac" | "windows" | "linux";

/**
 * How much of the agent's activity the transcript shows.
 *   focus    — prompts and answers; tools collapsed into one line per turn (edits, errors and approvals stay visible)
 *   standard — tool headers; diffs, errors and the tail of running commands open
 *   verbose  — everything expanded, including messages extensions marked as hidden
 */
export type Density = "focus" | "standard" | "verbose";

/** UI settings read from VS Code configuration (`piAtelier.chat.*`, `piAtelier.local.*`, `piAtelier.context.*`). */
export interface UiConfig {
  density: Density;
  /** How thinking blocks are shown by default. */
  thinking: "collapsed" | "preview" | "expanded";
  /** `enter` sends and Shift+Enter inserts a newline; `modEnter` sends with Ctrl/Cmd+Enter. */
  sendKey: "enter" | "modEnter";
  /** What the send key does while the agent is running. Alt+Enter does the other. */
  enterWhileStreaming: "steer" | "followUp";
  /** Keep the current prompt pinned at the top while scrolling through the answer. */
  pinPrompt: boolean;
  renderMath: boolean;
  renderMermaid: "off" | "onClick" | "auto";
  /** Maximum width of the transcript column in pixels. 0 means no limit. */
  maxContentWidth: number;
  /** Show tokens per second and time to first token. */
  showPerf: boolean;
  /** Show the context meter once usage exceeds this percentage. 0 shows it always. */
  meterThreshold: number;
  showTimestamps: boolean;
}

export const DEFAULT_UI_CONFIG: UiConfig = {
  density: "standard",
  thinking: "collapsed",
  sendKey: "enter",
  enterWhileStreaming: "steer",
  pinPrompt: true,
  renderMath: true,
  renderMermaid: "off",
  maxContentWidth: 0,
  showPerf: true,
  meterThreshold: 0,
  showTimestamps: false,
};

export interface InitPayload {
  schema: UiSchema;
  /** Which webview bundle this payload is for. */
  view: "chat" | "settings";
  /** Where the chat is shown. Layout adapts (the sidebar is narrow). */
  location: "sidebar" | "editor";
  /**
   * An incognito chat (an editor tab only): the webview never calls `setState` (no draft or scroll position is kept
   * by VS Code), shows the incognito badge and explanation, and hides what would write the conversation to a file.
   */
  incognito?: boolean;
  /** VS Code display language, for example `ja` or `en`. Used for `<html lang>` and `Intl`. */
  locale: string;
  /**
   * Contents of the localized string bundle (`vscode.l10n.bundle`), keyed by the English source text.
   * Null when the display language is English or has no bundle: the source strings are used as they are.
   */
  l10n: Record<string, string> | null;
  config: UiConfig;
  theme: ThemeKind;
  platform: Platform;
  productName: string;
  extensionVersion: string;
}

/**
 * Serializes an init payload for embedding in an HTML `<script type="application/json">` element.
 * Characters that could end the element or confuse the HTML parser are escaped.
 */
export function serializeInit(init: InitPayload): string {
  return JSON.stringify(init)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// ---------------------------------------------------------------------------------------------
// Host -> webview
// ---------------------------------------------------------------------------------------------

/** A toast. `code` selects localized text; `text` is raw detail (for example a message from a Pi extension). */
export interface ToastVM {
  level: "info" | "warning" | "error";
  code?: ToastCode;
  params?: Record<string, string | number>;
  text?: string;
  /** Warnings and errors stay until dismissed; info toasts fade. */
  sticky?: boolean;
}

export type ToastCode =
  /** A Pi extension called `notify`. `text` holds its message. */
  | "extNotify"
  /** A Pi extension replaced the composer text. The webview stashes the old draft and offers undo. */
  | "draftReplaced"
  | "copied"
  /** An intent failed. params: code (a `ReplyErrorCode`) */
  | "intentFailed"
  /** Files were restored. params: files */
  | "rewound"
  /** Some files were left alone because they changed outside the agent. params: files */
  | "rewindConflicts"
  /** The pasted image was rejected because the current model has no vision input. */
  | "noVision"
  /** `/compact` or "Compact now" on a conversation Pi keeps whole anyway (shorter than `keepRecentTokens`). */
  | "nothingToCompact"
  /** A manual compaction finished. params: before (tokens), after (estimated tokens, when Pi reports it) */
  | "compacted";

/** One-off instructions to the webview that are not part of the model. */
export type UiAction =
  | { t: "toast"; toast: ToastVM }
  | { t: "focusInput" }
  | { t: "blurInput" }
  /** Insert text at the caret (an `@path#L1-L5` reference from an editor command). */
  | { t: "insertText"; text: string }
  /** Replace the composer text (a Pi extension's `set_editor_text`). */
  | { t: "setDraft"; text: string }
  /** Move keyboard focus to the approval dock. */
  | { t: "focusApproval" }
  | { t: "cycleDensity" }
  | { t: "scrollToRow"; rowId: RowId }
  | { t: "scrollToBottom" }
  | { t: "openPicker"; picker: "model" | "mode" | "thinking" };

export type HostMsg =
  | { type: "snapshot"; snapshot: ChatSnapshot }
  | ({ type: "deltas"; sessionKey: string } & DeltaBatch)
  | { type: "reply"; reqId: string; ok: true; data: unknown }
  | { type: "reply"; reqId: string; ok: false; error: ReplyError }
  /** Settings or theme changed after startup. Only the changed fields are sent. */
  | { type: "config"; config: Partial<UiConfig>; theme?: ThemeKind }
  | { type: "ui"; action: UiAction };

export type HostMsgType = HostMsg["type"];

// ---------------------------------------------------------------------------------------------
// Webview -> host
// ---------------------------------------------------------------------------------------------

export type WebMsg =
  /** The webview is mounted and wants a snapshot. `sessionKey` and `seq` describe what it last had, for logs. */
  | { type: "ready"; schema: UiSchema; sessionKey?: string; seq?: number }
  /**
   * The mirror is out of sync and needs a fresh snapshot.
   *   gap    — a delta batch did not start at the current revision
   *   issue  — a delta did not apply cleanly
   *   schema — the host sent a schema the webview does not understand
   */
  | { type: "resync"; reason: "gap" | "issue" | "schema"; detail?: string }
  | { type: "intent"; reqId?: string; intent: Intent }
  /** Diagnostics for the extension's output channel. */
  | { type: "log"; level: "debug" | "info" | "warn" | "error"; message: string };

export type WebMsgType = WebMsg["type"];

const LOG_LEVELS: readonly string[] = ["debug", "info", "warn", "error"];
const RESYNC_REASONS: readonly string[] = ["gap", "issue", "schema"];
const MAX_REQ_ID = 128;
const MAX_LOG_CHARS = 16_384;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown, max: number): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= max);
}

/**
 * Validates an untrusted message from the webview. The result contains only known fields.
 * The host must pass every incoming message through this before acting on it.
 */
export function parseWebMsg(input: unknown): ParseResult<WebMsg> {
  if (!isRecord(input)) return { ok: false, error: "message must be an object" };
  switch (input.type) {
    case "ready": {
      if (input.schema !== UI_SCHEMA) return { ok: false, error: `ready: unsupported schema ${String(input.schema)}` };
      if (!optionalString(input.sessionKey, 512)) return { ok: false, error: "ready: invalid sessionKey" };
      const seq = input.seq;
      if (seq !== undefined && !(typeof seq === "number" && Number.isInteger(seq) && seq >= 0)) {
        return { ok: false, error: "ready: invalid seq" };
      }
      return {
        ok: true,
        value: {
          type: "ready",
          schema: UI_SCHEMA,
          ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
          ...(seq === undefined ? {} : { seq }),
        },
      };
    }
    case "resync": {
      const reason = input.reason;
      if (typeof reason !== "string" || !RESYNC_REASONS.includes(reason)) {
        return { ok: false, error: "resync: invalid reason" };
      }
      if (!optionalString(input.detail, MAX_LOG_CHARS)) return { ok: false, error: "resync: invalid detail" };
      return {
        ok: true,
        value: {
          type: "resync",
          reason: reason as "gap" | "issue" | "schema",
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        },
      };
    }
    case "intent": {
      const reqId = input.reqId;
      if (reqId !== undefined && !(typeof reqId === "string" && reqId.length > 0 && reqId.length <= MAX_REQ_ID)) {
        return { ok: false, error: "intent: invalid reqId" };
      }
      const parsed = parseIntent(input.intent);
      if (!parsed.ok) return parsed;
      return {
        ok: true,
        value: { type: "intent", ...(reqId === undefined ? {} : { reqId }), intent: parsed.value },
      };
    }
    case "log": {
      const level = input.level;
      if (typeof level !== "string" || !LOG_LEVELS.includes(level)) return { ok: false, error: "log: invalid level" };
      if (typeof input.message !== "string") return { ok: false, error: "log: invalid message" };
      return {
        ok: true,
        value: {
          type: "log",
          level: level as "debug" | "info" | "warn" | "error",
          message: input.message.slice(0, MAX_LOG_CHARS),
        },
      };
    }
    default:
      return { ok: false, error: `unknown message type: ${String(input.type).slice(0, 64)}` };
  }
}

/**
 * Extracts the `reqId` of a message that failed validation, so the host can still send an error reply.
 * Returns undefined when there is no usable id.
 */
export function reqIdOf(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const reqId = input.reqId;
  return typeof reqId === "string" && reqId.length > 0 && reqId.length <= MAX_REQ_ID ? reqId : undefined;
}
