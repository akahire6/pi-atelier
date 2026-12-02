// Turning what the user types into server entries: a command line, or pasted JSON in the shape other MCP
// clients document (`{ "mcpServers": { … } }`, `{ "<name>": { … } }` or a single entry). Pure.

import { MCP_SERVER_NAME_PATTERN } from "@shared/mcp";
import type { NewServer } from "./edits";
import { parseLenientJson } from "./importScan";

/**
 * Splits a command line into words the way a POSIX shell would for simple input: whitespace separates,
 * single quotes are literal, double quotes allow `\"` and `\\`, a backslash outside quotes escapes the next
 * character. No variables, globs or operators (Pi runs `command` without a shell). Undefined on an open quote.
 */
export function splitCommandLine(line: string): string[] | undefined {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\" && (line[i + 1] === '"' || line[i + 1] === "\\")) current += line[++i];
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      current += line[++i];
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (quote) return undefined;
  if (inWord) words.push(current);
  return words;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function looksLikeEntry(value: Record<string, unknown>): boolean {
  return typeof value.command === "string" || typeof value.url === "string" || typeof value.type === "string";
}

export type PastedServers =
  | { ok: true; servers: NewServer[] }
  /** A single entry without a name: ask for one. */
  | { ok: true; entry: Record<string, unknown> }
  | { ok: false; reason: "not-json" | "no-servers" | "invalid-name"; detail?: string };

/** Reads pasted JSON. Entries are taken as they are; the caller validates them through a proposal. */
export function parsePastedServers(text: string): PastedServers {
  const value = parseLenientJson(text.trim());
  if (!isRecord(value)) return { ok: false, reason: "not-json" };
  if (looksLikeEntry(value)) return { ok: true, entry: value };
  const map = isRecord(value.mcpServers) ? value.mcpServers : isRecord(value.servers) ? value.servers : value;
  const servers: NewServer[] = [];
  for (const [name, entry] of Object.entries(map)) {
    if (!isRecord(entry)) continue;
    if (!MCP_SERVER_NAME_PATTERN.test(name)) return { ok: false, reason: "invalid-name", detail: name };
    servers.push({ name, entry });
  }
  return servers.length > 0 ? { ok: true, servers } : { ok: false, reason: "no-servers" };
}
