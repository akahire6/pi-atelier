// Fixture session files for the views' tests (used by *.test.ts only). Every file is written to a temp dir.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function tempDir(prefix = "pia-views-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function header(id: string, cwd: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "session", version: 3, id, timestamp: "2026-11-30T10:00:00.000Z", cwd, ...extra };
}

/** A session entry. `at` is an ISO time; ids default to e1, e2, … */
export function entry(
  type: string,
  id: string,
  parentId: string | null,
  at: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type, id, parentId, timestamp: at, ...fields };
}

export function user(id: string, parentId: string | null, at: string, text: string): Record<string, unknown> {
  return entry("message", id, parentId, at, {
    message: { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(at) },
  });
}

export function assistant(
  id: string,
  parentId: string | null,
  at: string,
  text: string,
  extra: { toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[]; stopReason?: string } = {},
): Record<string, unknown> {
  const content: unknown[] = [];
  if (text) content.push({ type: "text", text });
  for (const call of extra.toolCalls ?? []) content.push({ type: "toolCall", ...call });
  return entry("message", id, parentId, at, {
    message: {
      role: "assistant",
      content,
      api: "openai-completions",
      provider: "mock",
      model: "mock-model",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: zeroCost() },
      stopReason: extra.stopReason ?? (extra.toolCalls?.length ? "toolUse" : "stop"),
      timestamp: Date.parse(at),
    },
  });
}

export function toolResult(
  id: string,
  parentId: string,
  at: string,
  toolCallId: string,
  toolName: string,
  text: string,
): Record<string, unknown> {
  return entry("message", id, parentId, at, {
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.parse(at),
    },
  });
}

function zeroCost() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function lines(records: readonly unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

/** Writes `<dir>/<name>` with the records, one per line. Returns the absolute path. */
export function writeSession(dir: string, name: string, records: readonly unknown[]): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines(records));
  return file;
}

export function appendRecords(file: string, records: readonly unknown[], raw = ""): void {
  fs.appendFileSync(file, lines(records) + raw);
}

/** Moves a file's mtime forward so that `(mtime, size)` changes even within one clock tick. */
export function touchLater(file: string, seconds = 5): void {
  const stat = fs.statSync(file);
  const next = new Date(stat.mtimeMs + seconds * 1000);
  fs.utimesSync(file, next, next);
}
