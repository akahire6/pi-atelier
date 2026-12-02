// Intents: everything the chat webview can ask the host to do.
//
// The webview never acts on its own. It sends an intent; the host validates it (`parseIntent`), performs
// it, and the visible result comes back through the snapshot / delta stream. An intent sent with a
// `reqId` also gets a direct reply: `IntentReplies` lists the payload for the intents that return data,
// every other intent is acknowledged with `null`.
//
// Field names are flat on purpose: it keeps the runtime validation table below exhaustive and simple.

import {
  type EntryId,
  PERMISSION_MODES,
  type PermissionMode,
  THINKING_LEVELS,
  type ThinkingLevel,
  type ToolCallId,
} from "@shared/protocol/common";
import type {
  ApprovalId,
  AttachmentId,
  BodyKey,
  DialogId,
  ImageId,
  MentionItemVM,
  ModelOptionVM,
  QueueItemId,
  ResultBlock,
  RowId,
} from "@shared/protocol/viewmodel";

// ---------------------------------------------------------------------------------------------
// Enumerations used by intents
// ---------------------------------------------------------------------------------------------

/**
 * How `send` is delivered while the agent is running.
 *   auto     — idle: a normal prompt; running: per the `enterWhileStreaming` setting
 *   steer    — interrupt-style: delivered at the next opportunity in the current run
 *   followUp — delivered after the current run finishes
 */
export const SEND_DELIVERIES = ["auto", "steer", "followUp"] as const;
export type SendDelivery = (typeof SEND_DELIVERIES)[number];

/**
 * allow        — run this call once
 * allowRule    — run it and add the rule `ruleId` (one of the approval's `suggestedRules`)
 * deny         — refuse; the model is told (with `feedback` when given) and continues
 * denyAndStop  — refuse and end the run
 */
export const APPROVAL_DECISIONS = ["allow", "allowRule", "deny", "denyAndStop"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/**
 * execute            — leave plan mode for `ask` and tell the agent to carry out the plan
 * executeAcceptEdits — the same, in `acceptEdits`
 * revise             — stay in plan mode and send `feedback` as the next message
 * keepPlanning       — dismiss the plan card and stay in plan mode
 */
export const PLAN_ACTIONS = ["execute", "executeAcceptEdits", "revise", "keepPlanning"] as const;
export type PlanAction = (typeof PLAN_ACTIONS)[number];

export const REWIND_TARGETS = ["code", "conversation", "both"] as const;
export type RewindTarget = (typeof REWIND_TARGETS)[number];

/** Whether leaving a branch produces a summary entry. */
export const SUMMARIZE_MODES = ["none", "auto", "custom"] as const;
export type SummarizeMode = (typeof SUMMARIZE_MODES)[number];

export const ATTACH_SOURCES = ["file", "folder", "selection", "diagnostics", "terminal"] as const;
export type AttachSource = (typeof ATTACH_SOURCES)[number];

export const ATTACH_STATES = ["on", "suggested"] as const;

export const SETTINGS_TABS = ["models", "mcp", "webSearch", "permissions", "advanced"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const ONBOARDING_ACTIONS = [
  /** Look for the `pi` executable again. */
  "retryDetect",
  /** Let the user pick the `pi` executable. */
  "pickPiPath",
  /** Open Pi's installation instructions. */
  "openInstallGuide",
  /** Scan for local model servers. */
  "detectServers",
  /** Open the Models tab of the settings view. */
  "openModelSettings",
  /** Re-run the health check of the current model's endpoint. */
  "retryConnect",
  /** Open VS Code's Workspace Trust editor. */
  "manageTrust",
  /** Hide a non-blocking banner until the condition changes. */
  "dismiss",
] as const;
export type OnboardingAction = (typeof ONBOARDING_ACTIONS)[number];

/** UI preferences the webview may persist to VS Code settings. */
export const UI_PREF_KEYS = ["density", "thinking"] as const;
export type UiPrefKey = (typeof UI_PREF_KEYS)[number];

// ---------------------------------------------------------------------------------------------
// The intent union
// ---------------------------------------------------------------------------------------------

export type Intent =
  // --- conversation -------------------------------------------------------------------------
  /** Send the composer text. Every tray attachment in state `on` is sent with it and removed from the tray. */
  | { kind: "send"; text: string; delivery: SendDelivery }
  /** Stop the current run. Pending approvals and dialogs are cancelled first. */
  | { kind: "abort" }
  /** Run a shell command as the user (`!cmd`); `excludeFromContext` is the `!!cmd` form. */
  | { kind: "bash"; command: string; excludeFromContext: boolean }
  | { kind: "bash.abort" }
  /** Cancel the countdown of an automatic retry. */
  | { kind: "retry.abort" }
  /**
   * Run the failed or cut-off assistant turn of `rowId` again: `error` re-sends the last user message's request
   * (Pi's own retry when available), `length` asks the model to continue where it stopped.
   */
  | { kind: "retry"; rowId: RowId; how: "again" | "continue" }
  | { kind: "compact"; instructions?: string }
  | { kind: "autoCompact.set"; enabled: boolean }

  // --- queue ----------------------------------------------------------------------------------
  | { kind: "queue.edit"; id: QueueItemId; text: string }
  | { kind: "queue.remove"; id: QueueItemId }

  // --- approvals ------------------------------------------------------------------------------
  /**
   * `similar` applies the same decision to the other pending approvals of the same kind that the user saw:
   * `similarIds` lists them (approvals that arrived after the dock was drawn are not in it). Without
   * `similarIds`, `similar` applies to `id` only.
   */
  | {
      kind: "approval.resolve";
      id: ApprovalId;
      decision: ApprovalDecision;
      ruleId?: string;
      feedback?: string;
      similar?: boolean;
      similarIds?: ApprovalId[];
    }
  /** Open the proposal in VS Code's native diff editor. */
  | { kind: "approval.openDiff"; id: ApprovalId }

  // --- extension dialogs ----------------------------------------------------------------------
  /** Answer a `select`, `input` or `editor` dialog. */
  | { kind: "dialog.value"; id: DialogId; value: string }
  /** Answer a `confirm` dialog. */
  | { kind: "dialog.confirm"; id: DialogId; confirmed: boolean }
  /** Dismiss any dialog. Also used to clear an expired one. */
  | { kind: "dialog.cancel"; id: DialogId }
  /** Edit an `editor` dialog's text in a real editor tab. */
  | { kind: "dialog.openInEditor"; id: DialogId }

  // --- mode, model ----------------------------------------------------------------------------
  | { kind: "mode.set"; mode: PermissionMode }
  | { kind: "model.list" }
  | { kind: "model.set"; provider: string; id: string }
  | { kind: "thinking.set"; level: ThinkingLevel }

  // --- plan -----------------------------------------------------------------------------------
  | { kind: "plan.resolve"; action: PlanAction; feedback?: string }

  // --- transcript -----------------------------------------------------------------------------
  /** Load the page of rows before the oldest loaded row. They arrive as a `rows.prepend` delta. */
  | { kind: "rows.loadBefore" }
  /** Fetch deferred content (a large tool result, full arguments, the system prompt). */
  | { kind: "body.get"; key: BodyKey }
  | { kind: "image.get"; id: ImageId }
  | { kind: "copy"; text: string }
  /** Open a file in the editor. `path` may be relative to the session's working directory. Lines are 1-based. */
  | { kind: "open.file"; path: string; line?: number; endLine?: number }
  /** Open an external link after the host has checked its scheme. */
  | { kind: "open.link"; url: string }
  /** Open the native diff for a finished or pending edit. */
  | { kind: "open.diff"; toolCallId: ToolCallId }
  | { kind: "open.settings"; tab?: SettingsTab }
  | { kind: "open.logs" }
  /** Open the session's JSONL file. */
  | { kind: "open.sessionFile" }
  /** Continue this session in Pi's terminal UI. */
  | { kind: "open.terminal" }

  // --- session tree, checkpoints --------------------------------------------------------------
  /** Rewind to just before a user message: restore files, move the conversation, or both. */
  | { kind: "rewind"; rowId: RowId; what: RewindTarget }
  /** Start a new session from a user message. */
  | { kind: "fork"; rowId: RowId }
  /** Switch to a sibling branch of a user message. `index` is 1-based. */
  | { kind: "branch.switch"; rowId: RowId; index: number }
  | { kind: "tree.navigate"; entryId: EntryId; summarize: SummarizeMode; instructions?: string }
  /** Set or clear (`null`) the label of a row's entry. */
  | { kind: "label.set"; rowId: RowId; label: string | null }
  /** Set or clear (`null`) the label of any session entry, loaded as a row or not (the session tree view). */
  | { kind: "label.setEntry"; entryId: EntryId; label: string | null }
  /** Start a new session from a user message entry, loaded as a row or not (the session tree view). */
  | { kind: "fork.entry"; entryId: EntryId }

  // --- attachments ----------------------------------------------------------------------------
  | { kind: "mention.search"; query: string; limit?: number }
  /** Add a chip to the tray. `path` is required for files and folders. */
  | { kind: "attach.add"; source: AttachSource; path?: string }
  /** Add a pasted or dropped image. */
  | { kind: "attach.addImage"; mime: string; dataBase64: string; name?: string }
  /** Accept a suggested chip (`on`) or turn a chip back into a suggestion. */
  | { kind: "attach.set"; id: AttachmentId; state: "on" | "suggested" }
  | { kind: "attach.remove"; id: AttachmentId }

  // --- slash commands -------------------------------------------------------------------------
  /** Run a command whose `source` is `builtin`. Commands from Pi are sent as text with `send`. */
  | { kind: "slash.run"; name: string; args?: string }

  // --- setup ----------------------------------------------------------------------------------
  | { kind: "onboarding.action"; action: OnboardingAction }
  /** Restart the Pi process (after a crash). */
  | { kind: "process.restart" }
  | { kind: "pref.set"; key: UiPrefKey; value: string };

export type IntentKind = Intent["kind"];
export type IntentOf<K extends IntentKind> = Extract<Intent, { kind: K }>;

// ---------------------------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------------------------

/** Reply payloads of the intents that return data. Every other intent replies with `null`. */
export interface IntentReplies {
  /**
   * started — a run began
   * queued  — added to the steering or follow-up queue
   * handled — consumed without a run (a Pi command)
   */
  send: { disposition: "started" | "queued" | "handled" };
  "model.list": { models: ModelOptionVM[] };
  "rows.loadBefore": { loaded: number };
  "body.get": { blocks: ResultBlock[] };
  "image.get": { mime: string; dataBase64: string };
  "mention.search": { items: MentionItemVM[] };
  "attach.add": { id: AttachmentId };
  "attach.addImage": { id: AttachmentId };
  /** `conflicts` lists files that changed outside the agent and were left alone. */
  rewind: { restoredFiles: number; conflicts: string[]; cancelled: boolean };
  fork: { cancelled: boolean };
  "fork.entry": { cancelled: boolean };
  "tree.navigate": { cancelled: boolean };
  "branch.switch": { cancelled: boolean };
}

export type IntentReply<K extends IntentKind> = K extends keyof IntentReplies ? IntentReplies[K] : null;

/**
 * Why an intent failed. `message` is raw detail for logs; the webview shows localized text chosen by `code`.
 *   invalid  — the message did not pass validation
 *   notReady — no Pi process or session yet
 *   busy     — not possible while the agent is running (for example rewind)
 *   notFound — the row, approval, dialog or body no longer exists
 *   expired  — the approval or dialog was already resolved
 *   refused  — not allowed (untrusted workspace, unsupported link scheme, restricted mode)
 *   failed   — anything else
 */
export const REPLY_ERROR_CODES = ["invalid", "notReady", "busy", "notFound", "expired", "refused", "failed"] as const;
export type ReplyErrorCode = (typeof REPLY_ERROR_CODES)[number];

export interface ReplyError {
  code: ReplyErrorCode;
  message: string;
}

// ---------------------------------------------------------------------------------------------
// Runtime validation (the host must not trust the webview)
// ---------------------------------------------------------------------------------------------

export const INTENT_LIMITS = {
  /** Composer text, feedback, instructions. */
  textChars: 1_000_000,
  /** Ids, names, short enumerations. */
  idChars: 512,
  pathChars: 8_192,
  urlChars: 8_192,
  /** Base64 of an image: about 10 MB of binary data. */
  imageBase64Chars: 14_000_000,
} as const;

type Check = (value: unknown) => boolean;
interface Field {
  check: Check;
  optional: boolean;
}

const req = (check: Check): Field => ({ check, optional: false });
const opt = (check: Check): Field => ({ check, optional: true });

const str =
  (max: number, min = 0): Check =>
  (value) =>
    typeof value === "string" && value.length >= min && value.length <= max;
const text = str(INTENT_LIMITS.textChars);
const id = str(INTENT_LIMITS.idChars, 1);
const bool: Check = (value) => typeof value === "boolean";
const int =
  (min: number, max: number): Check =>
  (value) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const oneOf =
  (values: readonly string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);
const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);

type FieldsOf<K extends IntentKind> = Record<Exclude<keyof IntentOf<K>, "kind">, Field>;

/** One entry per intent, one field per property. The mapped type makes omissions a compile error. */
const INTENT_FIELDS: { [K in IntentKind]: FieldsOf<K> } = {
  send: { text: req(text), delivery: req(oneOf(SEND_DELIVERIES)) },
  abort: {},
  bash: { command: req(str(INTENT_LIMITS.textChars, 1)), excludeFromContext: req(bool) },
  "bash.abort": {},
  "retry.abort": {},
  retry: { rowId: req(id), how: req(oneOf(["again", "continue"])) },
  compact: { instructions: opt(text) },
  "autoCompact.set": { enabled: req(bool) },

  "queue.edit": { id: req(id), text: req(text) },
  "queue.remove": { id: req(id) },

  "approval.resolve": {
    id: req(id),
    decision: req(oneOf(APPROVAL_DECISIONS)),
    ruleId: opt(id),
    feedback: opt(text),
    similar: opt(bool),
    similarIds: opt((value) => Array.isArray(value) && value.length <= 1000 && value.every(id)),
  },
  "approval.openDiff": { id: req(id) },

  "dialog.value": { id: req(id), value: req(text) },
  "dialog.confirm": { id: req(id), confirmed: req(bool) },
  "dialog.cancel": { id: req(id) },
  "dialog.openInEditor": { id: req(id) },

  "mode.set": { mode: req(oneOf(PERMISSION_MODES)) },
  "model.list": {},
  "model.set": { provider: req(id), id: req(id) },
  "thinking.set": { level: req(oneOf(THINKING_LEVELS)) },

  "plan.resolve": { action: req(oneOf(PLAN_ACTIONS)), feedback: opt(text) },

  "rows.loadBefore": {},
  "body.get": { key: req(id) },
  "image.get": { id: req(id) },
  copy: { text: req(text) },
  "open.file": {
    path: req(str(INTENT_LIMITS.pathChars, 1)),
    line: opt(int(1, 10_000_000)),
    endLine: opt(int(1, 10_000_000)),
  },
  "open.link": { url: req(str(INTENT_LIMITS.urlChars, 1)) },
  "open.diff": { toolCallId: req(id) },
  "open.settings": { tab: opt(oneOf(SETTINGS_TABS)) },
  "open.logs": {},
  "open.sessionFile": {},
  "open.terminal": {},

  rewind: { rowId: req(id), what: req(oneOf(REWIND_TARGETS)) },
  fork: { rowId: req(id) },
  "branch.switch": { rowId: req(id), index: req(int(1, 10_000)) },
  "tree.navigate": { entryId: req(id), summarize: req(oneOf(SUMMARIZE_MODES)), instructions: opt(text) },
  "label.set": { rowId: req(id), label: req(nullable(str(INTENT_LIMITS.idChars))) },
  "label.setEntry": { entryId: req(id), label: req(nullable(str(INTENT_LIMITS.idChars))) },
  "fork.entry": { entryId: req(id) },

  "mention.search": { query: req(str(INTENT_LIMITS.idChars)), limit: opt(int(1, 200)) },
  "attach.add": { source: req(oneOf(ATTACH_SOURCES)), path: opt(str(INTENT_LIMITS.pathChars, 1)) },
  "attach.addImage": {
    mime: req(str(100, 1)),
    dataBase64: req(str(INTENT_LIMITS.imageBase64Chars, 1)),
    name: opt(str(INTENT_LIMITS.idChars)),
  },
  "attach.set": { id: req(id), state: req(oneOf(ATTACH_STATES)) },
  "attach.remove": { id: req(id) },

  "slash.run": { name: req(id), args: opt(text) },

  "onboarding.action": { action: req(oneOf(ONBOARDING_ACTIONS)) },
  "process.restart": {},
  "pref.set": { key: req(oneOf(UI_PREF_KEYS)), value: req(str(INTENT_LIMITS.idChars)) },
};

/** Every intent kind, for tests and exhaustive handling. */
export const INTENT_KINDS = Object.keys(INTENT_FIELDS) as IntentKind[];

/** Cross-field rules that the per-field table cannot express. Returns an error message or null. */
function crossCheck(intent: Intent): string | null {
  switch (intent.kind) {
    case "approval.resolve":
      return intent.decision === "allowRule" && intent.ruleId === undefined
        ? "approval.resolve: allowRule requires ruleId"
        : null;
    case "attach.add":
      return (intent.source === "file" || intent.source === "folder") && intent.path === undefined
        ? `attach.add: ${intent.source} requires path`
        : null;
    case "open.file":
      return intent.endLine !== undefined && (intent.line === undefined || intent.endLine < intent.line)
        ? "open.file: endLine requires line and must not precede it"
        : null;
    case "attach.addImage":
      return /^image\/(png|jpeg|gif|webp)$/.test(intent.mime) ? null : "attach.addImage: unsupported image type";
    default:
      return null;
  }
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Validates an untrusted value as an intent. The returned intent contains only the declared fields:
 * anything else in the input is dropped.
 */
export function parseIntent(input: unknown): ParseResult<Intent> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "intent must be an object" };
  }
  const record = input as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !Object.hasOwn(INTENT_FIELDS, kind)) {
    return { ok: false, error: `unknown intent kind: ${typeof kind === "string" ? kind.slice(0, 64) : typeof kind}` };
  }
  const fields = INTENT_FIELDS[kind as IntentKind] as Record<string, Field>;
  const clean: Record<string, unknown> = { kind };
  for (const [name, field] of Object.entries(fields)) {
    const value = record[name];
    if (value === undefined) {
      if (!field.optional) return { ok: false, error: `${kind}: missing field ${name}` };
      continue;
    }
    if (!field.check(value)) return { ok: false, error: `${kind}: invalid field ${name}` };
    clean[name] = value;
  }
  const intent = clean as Intent;
  const problem = crossCheck(intent);
  return problem ? { ok: false, error: problem } : { ok: true, value: intent };
}
