// Primitive types shared by every protocol file. Keep this file dependency-free.

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** Pi's thinking levels, weakest to strongest. */
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const PERMISSION_MODES = ["ask", "acceptEdits", "auto", "plan"] as const;
/**
 * How tool calls are approved.
 *   ask         — confirm edits (with a diff), shell commands and other non-read-only tools (default)
 *   acceptEdits — edits inside the workspace run without asking; everything else as in `ask`
 *   auto        — nothing asks; this is Pi's native behavior
 *   plan        — read-only: edits and non-read-only tools are refused
 */
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Coarse tool category used for rendering and for approval policy. */
export type ToolKind =
  | "read"
  | "bash"
  | "edit"
  | "write"
  | "grep"
  | "find"
  | "ls"
  | "webSearch"
  | "webFetch"
  | "mcp"
  | "codemode"
  | "toolSearch"
  | "other";

/** Id of a session entry in Pi's JSONL session tree (8 hex characters). */
export type EntryId = string;
/** Id of a tool call. Nested calls made by another tool are `<parent id>/<n>`. */
export type ToolCallId = string;
