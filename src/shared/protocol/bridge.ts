// Bridge protocol v1: how the VS Code extension host talks to our bridge extension running inside Pi.
//
// There is no extra socket. Everything rides on Pi's RPC stream, using the extension UI sub-protocol:
//
//   Pi → host, needs an answer (approval gate)
//       ctx.ui.input(title, placeholder, { signal })
//         title       = "[pia1] <tool> <short summary>"   human-readable; other extensions can see it
//         placeholder = JSON envelope { v, k, t: "gate", … }
//       answered with extension_ui_response.value = JSON envelope { v, k, t: "gateReply", … }
//
//   Pi → host, no answer (hello, op results, events)
//       ctx.ui.setStatus("pia", JSON envelope { v, k, t: "hello" | "result" | "event", … })
//
//   host → Pi (operations RPC does not offer: tree navigation, reload, plan mode, …)
//       RPC `prompt` with message "/pia <JSON envelope { v, k, t: "op", id, op }>"
//       Extension commands run immediately, even while the agent is streaming, and add nothing to the session.
//
// Every envelope carries the protocol version `v` and the per-process token `k` that the host passed
// to Pi in the environment. A message with the wrong token or version is rejected by both sides.
//
// All parse functions return a discriminated result and never throw.
// See docs/design/core.md, "Bridge protocol v1".

import { BRIDGE_PREFIX } from "../identity";
import type { EntryId, ToolCallId } from "./common";

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

export const BRIDGE_VERSION = 1;
/** Name of the bridge's extension command. The host sends `/${BRIDGE_COMMAND} <json>` as a prompt. */
export const BRIDGE_COMMAND = BRIDGE_PREFIX;
/** `statusKey` of bridge `setStatus` records. */
export const BRIDGE_STATUS_KEY = BRIDGE_PREFIX;
/** Prefix of the `title` of bridge `input` dialogs, for example `[pia1]`. */
export const BRIDGE_DIALOG_MARKER = `[${BRIDGE_PREFIX}${BRIDGE_VERSION}]`;

const ENV_PREFIX = BRIDGE_PREFIX.toUpperCase();
/** Environment variables the host sets when it spawns Pi. The bridge deletes them from `process.env` after reading. */
export const BRIDGE_ENV = {
  /** Random per-process token echoed in every envelope. */
  token: `${ENV_PREFIX}_BRIDGE_TOKEN`,
  /**
   * The host's project-trust decision for the bridge's `project_trust` handler: `yes` | `no`, or
   * `yes:remember` | `no:remember` to have Pi save the decision for this folder. Absent = undecided.
   */
  projectTrust: `${ENV_PREFIX}_PROJECT_TRUST`,
} as const;

export const BRIDGE_LIMITS = {
  /** Largest file content (per side, UTF-8 bytes) sent in a gate preview. Larger files are sent as hashes only. */
  previewSideBytes: 2 * 1024 * 1024,
  /** Largest host → Pi op envelope (UTF-8 bytes of the JSON). */
  opBytes: 1024 * 1024,
  /** Longest summary in a gate title (characters). */
  titleSummaryChars: 120,
  /** Shortest token the parsers accept. */
  minTokenChars: 16,
} as const;

/** `beforeHash` value for a file that does not exist yet. Otherwise hashes are lowercase hex SHA-256 of the file bytes. */
export const HASH_ABSENT = "absent";

// ---------------------------------------------------------------------------------------------
// Parse results
// ---------------------------------------------------------------------------------------------

export type BridgeParseError =
  /** Not a bridge message at all (wrong status key, title without the marker, …). Treat as a normal record. */
  | "not-bridge"
  | "bad-json"
  | "bad-version"
  | "bad-token"
  /** Right envelope, wrong shape. `detail` names the offending field. */
  | "invalid"
  | "too-large";

export type BridgeParse<T> = { ok: true; value: T } | { ok: false; error: BridgeParseError; detail?: string };

function fail<T>(error: BridgeParseError, detail?: string): BridgeParse<T> {
  return detail === undefined ? { ok: false, error } : { ok: false, error, detail };
}

// ---------------------------------------------------------------------------------------------
// Message types
// ---------------------------------------------------------------------------------------------

interface Envelope {
  v: typeof BRIDGE_VERSION;
  /** Token. */
  k: string;
}

/** MCP-style tool annotations, as reported by `pi.getAllTools()`. Unverified hints. */
export interface ToolHints {
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
}

export interface BridgeToolInfo {
  name: string;
  /** Whether the tool is currently declared to the model. */
  active: boolean;
  /** Where the tool comes from: `builtin`, an extension path, `mcp:<server>`, … */
  source?: string;
  /** Pi tool exposure: `direct`, `model-only`, `codemode`, `deferred`, `hidden`. */
  exposure?: string;
  hints?: ToolHints;
}

/** Optional abilities the bridge found in this Pi version by feature detection. */
export type BridgeCapability =
  /** `createEditToolDefinition` dry-run works, so edit gates carry exact before/after content. */
  "dryRunEdit" | "navigateTree" | "reload" | "refreshModels" | "setActiveTools" | "label" | (string & {});

export type BridgeSessionReason = "startup" | "reload" | "new" | "resume" | "fork" | (string & {});

/** Sent on every `session_start`. The host must not send ops or prompts before the first hello. */
export interface BridgeHello extends Envelope {
  t: "hello";
  /** Version of the bridge build (the extension's own version). */
  bridgeVersion: string;
  piVersion?: string;
  reason: BridgeSessionReason;
  sessionId: string;
  /** Absent until Pi has persisted the session, and with `--no-session`. */
  sessionFile?: string;
  cwd: string;
  /** Whether project-local Pi resources are trusted for this session. */
  trusted: boolean;
  caps: BridgeCapability[];
  tools: BridgeToolInfo[];
  /** The configuration the bridge is currently applying (defaults until the host sends `config`). */
  config: BridgeConfig;
}

/**
 * Which tool calls the bridge lets through without asking the host.
 *   readOnly  — only read-only tools (read, grep, find, ls, tools with a readOnly hint). Default, and fail-closed.
 *   nonWrites — everything except edit/write, which still round-trip so the host can checkpoint them.
 *   all       — nothing is gated.
 */
export type BridgeAutoAllow = "readOnly" | "nonWrites" | "all";

export interface BridgeConfig {
  autoAllow: BridgeAutoAllow;
  /** Per-side cap for file previews in gates, UTF-8 bytes. Clamped to `BRIDGE_LIMITS.previewSideBytes`. */
  previewMaxBytes: number;
  /**
   * The workspace folders (absolute). In `readOnly`, `read` / `grep` / `find` / `ls` pass without asking only when
   * their path (and its real path) stays inside one of them and is not a secret; everything else goes to the host.
   * Absent: the session's working directory. Empty: every read goes to the host.
   */
  roots?: string[];
}

export const DEFAULT_BRIDGE_CONFIG: BridgeConfig = {
  autoAllow: "readOnly",
  previewMaxBytes: BRIDGE_LIMITS.previewSideBytes,
};

/** Exact effect of an edit/write, computed by the bridge with Pi's own edit implementation before anything is written. */
export interface GateFilePreview {
  kind: "file";
  /** Absolute path the tool will write. */
  path: string;
  /** SHA-256 of the current file, or `HASH_ABSENT`. The host echoes it as `expect` when it allows. */
  beforeHash: string;
  /** Current content; `null` when the file does not exist. Absent when `omitted` is set. */
  before?: string | null;
  /** Content the tool would write. Absent when `omitted` is set. */
  after?: string;
  /** Why content is not included. The host then shows sizes instead of a diff. */
  omitted?: "tooLarge" | "binary";
  beforeBytes?: number;
  afterBytes?: number;
  /** 1-based line of the first change, when known. */
  firstChangedLine?: number;
}

/** Approval request for one tool call. Arrives after `tool_execution_start` for the same `toolCallId`. */
export interface GateRequest extends Envelope {
  t: "gate";
  toolCallId: ToolCallId;
  /** Set when another tool (for example a codemode script) issued the call. */
  parentToolCallId?: ToolCallId;
  tool: string;
  /** The validated tool arguments exactly as they will be executed. */
  input: unknown;
  /** Starts at 0; incremented each time the bridge re-issues the gate after `recompute` or a failed `expect`. */
  rev: number;
  hints?: ToolHints;
  preview?: GateFilePreview;
}

export type GateReply = Envelope &
  (
    | {
        t: "gateReply";
        d: "allow";
        /**
         * `beforeHash` the host based its decision (and checkpoint) on. If the file no longer matches,
         * the bridge does not run the tool and re-issues the gate with a fresh preview.
         */
        expect?: string;
        /** Final file content chosen by the user in the diff editor. Replaces the tool's own result. */
        content?: string;
      }
    | {
        t: "gateReply";
        d: "deny";
        /** Returned to the model as the tool's error text. English, written for the model. */
        reason: string;
        /** Ask Pi to stop after this tool batch instead of calling the model again. */
        terminate?: boolean;
      }
    /** The file changed or the user asked for a refresh: compute the preview again and ask again. */
    | { t: "gateReply"; d: "recompute" }
  );

export type BridgeOp =
  | { name: "ping" }
  | { name: "config"; config: Partial<BridgeConfig> }
  /** Enter or leave plan mode. The bridge adds one visible notice to the conversation on each change. */
  | { name: "plan"; active: boolean; hideWriteTools?: boolean }
  /** Move the session leaf to another entry (`ctx.navigateTree`). Only valid while idle. */
  | {
      name: "navigate";
      targetId: EntryId;
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
    }
  /** Reload extensions, skills, prompts, settings and MCP servers (`ctx.reload`). A new hello follows. */
  | { name: "reload" }
  /** Re-read models.json (`ctx.modelRegistry.refresh`). */
  | { name: "refreshModels" }
  | { name: "tools.set"; active: string[] }
  /** Set a label on an entry; absent `label` clears it. */
  | { name: "label"; targetId: EntryId; label?: string };

export type BridgeOpName = BridgeOp["name"];

/** `data` of a successful result, per op. */
export interface BridgeOpResultMap {
  ping: { bridgeVersion: string };
  config: { config: BridgeConfig };
  plan: { active: boolean };
  navigate: { cancelled: boolean; leafId?: EntryId | null; editorText?: string };
  reload: Record<string, never>;
  refreshModels: Record<string, never>;
  "tools.set": { active: string[] };
  label: Record<string, never>;
}

export interface BridgeOpMessage extends Envelope {
  t: "op";
  /** Correlates the result. */
  id: string;
  op: BridgeOp;
}

export type BridgeResult = Envelope &
  ({ t: "result"; id: string; ok: true; data?: unknown } | { t: "result"; id: string; ok: false; error: string });

export type BridgeEventBody =
  /** The registered tool set or the active set changed (for example an MCP server connected). */
  | { name: "tools"; tools: BridgeToolInfo[] }
  /** The session leaf moved (navigation started by us or by another extension). */
  | { name: "tree"; leafId: EntryId | null; editorText?: string }
  /** The arguments that ran differ from the ones the host approved: another extension changed them afterwards. */
  | { name: "inputChanged"; toolCallId: ToolCallId; tool: string }
  | { name: "log"; level: "info" | "warning" | "error"; message: string };

export interface BridgeEvent extends Envelope {
  t: "event";
  event: BridgeEventBody;
}

/** Everything that arrives through `setStatus`. */
export type BridgeStatusMessage = BridgeHello | BridgeResult | BridgeEvent;

/** A message body without the envelope fields, as callers build it. */
export type Body<T> = T extends unknown ? Omit<T, "v" | "k"> : never;

// ---------------------------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isStr(value: unknown): value is string {
  return typeof value === "string";
}
function isNonEmptyStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function isOptStr(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}
function isOptBool(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
function isOptCount(value: unknown): value is number | undefined {
  return value === undefined || isCount(value);
}
function isStrArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isStr);
}

const encoder = new TextEncoder();

/** UTF-8 size of a string in bytes. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Checks JSON text for the envelope: object, version, token. */
function openEnvelope(text: string | undefined, token: string, kinds: readonly string[]): BridgeParse<Obj> {
  if (!isNonEmptyStr(text)) return fail("invalid", "empty payload");
  const parsed = parseJson(text);
  if (!parsed.ok) return fail("bad-json");
  const value = parsed.value;
  if (!isObj(value)) return fail("invalid", "payload is not an object");
  if (value.v !== BRIDGE_VERSION) return fail("bad-version", `v=${String(value.v)}`);
  if (!isValidToken(token) || value.k !== token) return fail("bad-token");
  if (!isStr(value.t) || !kinds.includes(value.t)) return fail("invalid", `t=${String(value.t)}`);
  return { ok: true, value };
}

/** A usable token: long enough and free of whitespace and quotes. */
export function isValidToken(token: unknown): token is string {
  return isStr(token) && token.length >= BRIDGE_LIMITS.minTokenChars && /^[A-Za-z0-9_-]+$/.test(token);
}

function seal(body: object, token: string): string {
  return JSON.stringify({ v: BRIDGE_VERSION, k: token, ...body });
}

// ---------------------------------------------------------------------------------------------
// Shape validators
// ---------------------------------------------------------------------------------------------

function validHints(value: unknown): value is ToolHints | undefined {
  if (value === undefined) return true;
  if (!isObj(value)) return false;
  return (
    isOptBool(value.readOnly) &&
    isOptBool(value.destructive) &&
    isOptBool(value.idempotent) &&
    isOptBool(value.openWorld)
  );
}

function validToolInfo(value: unknown): value is BridgeToolInfo {
  return (
    isObj(value) &&
    isNonEmptyStr(value.name) &&
    typeof value.active === "boolean" &&
    isOptStr(value.source) &&
    isOptStr(value.exposure) &&
    validHints(value.hints)
  );
}

function validToolList(value: unknown): value is BridgeToolInfo[] {
  return Array.isArray(value) && value.every(validToolInfo);
}

const AUTO_ALLOW: readonly string[] = ["readOnly", "nonWrites", "all"];

/** Most workspace folders a config may name. */
const MAX_ROOTS = 256;

function validRoots(value: unknown): boolean {
  return value === undefined || (isStrArray(value) && value.length <= MAX_ROOTS && value.every(isNonEmptyStr));
}

function validConfig(value: unknown): value is BridgeConfig {
  return (
    isObj(value) &&
    isStr(value.autoAllow) &&
    AUTO_ALLOW.includes(value.autoAllow) &&
    isCount(value.previewMaxBytes) &&
    validRoots(value.roots)
  );
}

function validPartialConfig(value: unknown): value is Partial<BridgeConfig> {
  if (!isObj(value)) return false;
  if (value.autoAllow !== undefined && !(isStr(value.autoAllow) && AUTO_ALLOW.includes(value.autoAllow))) return false;
  return isOptCount(value.previewMaxBytes) && validRoots(value.roots);
}

function validPreview(value: unknown): string | undefined {
  if (!isObj(value)) return "preview";
  if (value.kind !== "file") return "preview.kind";
  if (!isNonEmptyStr(value.path)) return "preview.path";
  if (!isNonEmptyStr(value.beforeHash)) return "preview.beforeHash";
  if (!(value.before === undefined || value.before === null || isStr(value.before))) return "preview.before";
  if (!isOptStr(value.after)) return "preview.after";
  if (!(value.omitted === undefined || value.omitted === "tooLarge" || value.omitted === "binary")) {
    return "preview.omitted";
  }
  if (value.omitted === undefined && (value.before === undefined || value.after === undefined)) {
    return "preview content missing";
  }
  if (!isOptCount(value.beforeBytes) || !isOptCount(value.afterBytes)) return "preview bytes";
  if (!isOptCount(value.firstChangedLine)) return "preview.firstChangedLine";
  return undefined;
}

function validOp(value: unknown): string | undefined {
  if (!isObj(value) || !isStr(value.name)) return "op.name";
  switch (value.name) {
    case "ping":
    case "reload":
    case "refreshModels":
      return undefined;
    case "config":
      return validPartialConfig(value.config) ? undefined : "op.config";
    case "plan":
      return typeof value.active === "boolean" && isOptBool(value.hideWriteTools) ? undefined : "op.plan";
    case "navigate":
      return isNonEmptyStr(value.targetId) &&
        isOptBool(value.summarize) &&
        isOptStr(value.customInstructions) &&
        isOptBool(value.replaceInstructions) &&
        isOptStr(value.label)
        ? undefined
        : "op.navigate";
    case "tools.set":
      return isStrArray(value.active) ? undefined : "op.active";
    case "label":
      return isNonEmptyStr(value.targetId) && isOptStr(value.label) ? undefined : "op.label";
    default:
      return `op.name=${value.name}`;
  }
}

function validEventBody(value: unknown): string | undefined {
  if (!isObj(value) || !isStr(value.name)) return "event.name";
  switch (value.name) {
    case "tools":
      return validToolList(value.tools) ? undefined : "event.tools";
    case "tree":
      return (value.leafId === null || isStr(value.leafId)) && isOptStr(value.editorText) ? undefined : "event.tree";
    case "inputChanged":
      return isNonEmptyStr(value.toolCallId) && isNonEmptyStr(value.tool) ? undefined : "event.inputChanged";
    case "log":
      return (value.level === "info" || value.level === "warning" || value.level === "error") && isStr(value.message)
        ? undefined
        : "event.log";
    default:
      return `event.name=${value.name}`;
  }
}

// ---------------------------------------------------------------------------------------------
// Status messages: hello / result / event   (Pi → host, via setStatus)
// ---------------------------------------------------------------------------------------------

/** True when a `setStatus` record belongs to the bridge. Such records must not be shown as extension status. */
export function isBridgeStatus(request: { method?: unknown; statusKey?: unknown }): boolean {
  return request.method === "setStatus" && request.statusKey === BRIDGE_STATUS_KEY;
}

/** Bridge side: builds the `statusText` for `ctx.ui.setStatus(BRIDGE_STATUS_KEY, …)`. */
export function encodeStatus(body: Body<BridgeStatusMessage>, token: string): string {
  return seal(body, token);
}

/** Host side: parses the `statusText` of a record for which `isBridgeStatus` is true. */
export function parseStatus(statusText: string | undefined, token: string): BridgeParse<BridgeStatusMessage> {
  const opened = openEnvelope(statusText, token, ["hello", "result", "event"]);
  if (!opened.ok) return opened;
  const m = opened.value;

  if (m.t === "hello") {
    if (!isNonEmptyStr(m.bridgeVersion)) return fail("invalid", "bridgeVersion");
    if (!isOptStr(m.piVersion)) return fail("invalid", "piVersion");
    if (!isNonEmptyStr(m.reason)) return fail("invalid", "reason");
    if (!isNonEmptyStr(m.sessionId)) return fail("invalid", "sessionId");
    if (!isOptStr(m.sessionFile)) return fail("invalid", "sessionFile");
    if (!isNonEmptyStr(m.cwd)) return fail("invalid", "cwd");
    if (typeof m.trusted !== "boolean") return fail("invalid", "trusted");
    if (!isStrArray(m.caps)) return fail("invalid", "caps");
    if (!validToolList(m.tools)) return fail("invalid", "tools");
    if (!validConfig(m.config)) return fail("invalid", "config");
    return { ok: true, value: m as unknown as BridgeHello };
  }

  if (m.t === "result") {
    if (!isNonEmptyStr(m.id)) return fail("invalid", "id");
    if (m.ok === true) return { ok: true, value: m as unknown as BridgeResult };
    if (m.ok === false && isStr(m.error)) return { ok: true, value: m as unknown as BridgeResult };
    return fail("invalid", "ok/error");
  }

  const problem = validEventBody(m.event);
  if (problem) return fail("invalid", problem);
  return { ok: true, value: m as unknown as BridgeEvent };
}

// ---------------------------------------------------------------------------------------------
// Gate: request (Pi → host, via an input dialog) and reply (host → Pi)
// ---------------------------------------------------------------------------------------------

function oneLine(text: string, maxChars: number): string {
  // Collapse whitespace and drop control characters so the title stays a single readable line.
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029 ? " " : ch;
  }
  out = out.replace(/\s+/g, " ").trim();
  const chars = Array.from(out);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : out;
}

/** A short description of a tool call for the dialog title: the path for edit/write/read, the command for bash. */
export function gateSummary(tool: string, input: unknown): string {
  if (!isObj(input)) return "";
  const pick = (key: string) => (isStr(input[key]) ? (input[key] as string) : undefined);
  const text =
    tool === "bash" || tool === "powershell"
      ? pick("command")
      : (pick("path") ?? pick("file_path") ?? pick("url") ?? pick("query") ?? pick("command") ?? pick("pattern"));
  return text === undefined ? "" : oneLine(text, BRIDGE_LIMITS.titleSummaryChars);
}

/**
 * Title of a gate dialog: `[pia1] <tool> <summary>`. It is deliberately readable and carries no payload,
 * because Pi shows dialog titles to every extension (`ui_prompt_start`).
 */
export function formatGateTitle(tool: string, summary = ""): string {
  const name = oneLine(tool, 80);
  const rest = oneLine(summary, BRIDGE_LIMITS.titleSummaryChars);
  return rest ? `${BRIDGE_DIALOG_MARKER} ${name} ${rest}` : `${BRIDGE_DIALOG_MARKER} ${name}`;
}

/** True when an extension UI request is a bridge gate dialog rather than another extension's dialog. */
export function isBridgeDialog(request: { method?: unknown; title?: unknown }): boolean {
  return request.method === "input" && isStr(request.title) && request.title.startsWith(BRIDGE_DIALOG_MARKER);
}

/** Bridge side: builds the arguments for `ctx.ui.input(title, placeholder, { signal })`. */
export function encodeGate(body: Body<GateRequest>, token: string): { title: string; placeholder: string } {
  return {
    title: formatGateTitle(body.tool, gateSummary(body.tool, body.input)),
    placeholder: seal(body, token),
  };
}

/** Host side: parses an `input` dialog for which `isBridgeDialog` is true. */
export function parseGate(title: string, placeholder: string | undefined, token: string): BridgeParse<GateRequest> {
  if (!title.startsWith(BRIDGE_DIALOG_MARKER)) return fail("not-bridge");
  const opened = openEnvelope(placeholder, token, ["gate"]);
  if (!opened.ok) return opened;
  const m = opened.value;
  if (!isNonEmptyStr(m.toolCallId)) return fail("invalid", "toolCallId");
  if (!isOptStr(m.parentToolCallId)) return fail("invalid", "parentToolCallId");
  if (!isNonEmptyStr(m.tool)) return fail("invalid", "tool");
  if (!("input" in m)) return fail("invalid", "input");
  if (!isCount(m.rev)) return fail("invalid", "rev");
  if (!validHints(m.hints)) return fail("invalid", "hints");
  if (m.preview !== undefined) {
    const problem = validPreview(m.preview);
    if (problem) return fail("invalid", problem);
  }
  return { ok: true, value: m as unknown as GateRequest };
}

/** Host side: builds the `value` of the `extension_ui_response` that answers a gate. */
export function encodeGateReply(body: Body<GateReply>, token: string): string {
  return seal(body, token);
}

/**
 * Bridge side: parses the dialog result. `undefined` (cancelled, aborted, host gone) and anything
 * malformed are failures, and the bridge must treat every failure as a denial.
 */
export function parseGateReply(value: string | undefined, token: string): BridgeParse<GateReply> {
  if (value === undefined) return fail("invalid", "no reply");
  const opened = openEnvelope(value, token, ["gateReply"]);
  if (!opened.ok) return opened;
  const m = opened.value;
  switch (m.d) {
    case "allow":
      if (!isOptStr(m.expect)) return fail("invalid", "expect");
      if (!isOptStr(m.content)) return fail("invalid", "content");
      return { ok: true, value: m as unknown as GateReply };
    case "deny":
      if (!isStr(m.reason)) return fail("invalid", "reason");
      if (!isOptBool(m.terminate)) return fail("invalid", "terminate");
      return { ok: true, value: m as unknown as GateReply };
    case "recompute":
      return { ok: true, value: m as unknown as GateReply };
    default:
      return fail("invalid", `d=${String(m.d)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Ops (host → Pi, via the `/pia` extension command)
// ---------------------------------------------------------------------------------------------

/** The text before the JSON in an op prompt, for example `/pia `. */
export const BRIDGE_COMMAND_PREFIX = `/${BRIDGE_COMMAND} `;

/**
 * Host side: builds the `message` of the RPC `prompt` that runs an op.
 * Send it only after a hello: without the bridge loaded, Pi would treat the text as a normal prompt
 * for the model. The prompt response must have `disposition: "handled"`.
 */
export function encodeOp(id: string, op: BridgeOp, token: string): BridgeParse<string> {
  if (!isNonEmptyStr(id)) return fail("invalid", "id");
  const problem = validOp(op);
  if (problem) return fail("invalid", problem);
  const json = seal({ t: "op", id, op }, token);
  if (utf8Bytes(json) > BRIDGE_LIMITS.opBytes) return fail("too-large");
  return { ok: true, value: `${BRIDGE_COMMAND_PREFIX}${json}` };
}

/** Bridge side: parses the argument string its command handler receives (the text after `/pia `). */
export function parseOp(args: string, token: string): BridgeParse<BridgeOpMessage> {
  const text = args.trim();
  if (utf8Bytes(text) > BRIDGE_LIMITS.opBytes) return fail("too-large");
  const opened = openEnvelope(text, token, ["op"]);
  if (!opened.ok) return opened;
  const m = opened.value;
  if (!isNonEmptyStr(m.id)) return fail("invalid", "id");
  const problem = validOp(m.op);
  if (problem) return fail("invalid", problem);
  return { ok: true, value: m as unknown as BridgeOpMessage };
}

/** Applies a partial config on top of the current one, clamping the preview size to the protocol limit. */
export function mergeBridgeConfig(current: BridgeConfig, patch: Partial<BridgeConfig>): BridgeConfig {
  const previewMaxBytes = Math.min(
    Math.max(0, Math.floor(patch.previewMaxBytes ?? current.previewMaxBytes)),
    BRIDGE_LIMITS.previewSideBytes,
  );
  const roots = patch.roots ?? current.roots;
  return { autoAllow: patch.autoAllow ?? current.autoAllow, previewMaxBytes, ...(roots ? { roots: [...roots] } : {}) };
}
