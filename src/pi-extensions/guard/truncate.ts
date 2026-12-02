// Guard logic, free of Pi's runtime so it can be unit tested (docs/design/services.md §4).
//
//   readGuardConfig(env)                 PIA_GUARD_CONFIG (JSON) → GuardConfig; the variable is deleted from env
//   guardModeFor(toolName)               "head" | "headTail" | undefined (not guarded)
//   capTokensFor(config, contextWindow)  fixed cap, or toolOutputCapTokens(W)
//   truncateToolResult(input)            the replacement result, or undefined when nothing needs cutting
//   FullOutputStore                      0600 files in a private 0700 folder for the full text
//
// The cut text and the marker are what the model receives AND what the user sees in the chat: nothing is
// hidden. The marker comes from `formatTruncationMarker` (src/shared/budget.ts).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  estimateTokens,
  formatTruncationMarker,
  PI_DEFAULT_CONTEXT_WINDOW,
  type TruncationMode,
  toolOutputCapTokens,
  truncateToTokens,
} from "@shared/budget";

/** Environment variable the host sets (JSON). Removed from `process.env` after reading. */
export const GUARD_CONFIG_ENV = "PIA_GUARD_CONFIG";

/**
 * Same shape as the host's `GuardRuntimeConfig` (src/host/services/models/guardEnv.ts). Duplicated because
 * pi-extensions may not import host code; it belongs in src/shared (requested in the report).
 */
export interface GuardConfig {
  enabled: boolean;
  /** Fixed cap in tokens; 0 or absent = from the context window. */
  capTokens?: number;
  /** Folder for full outputs; default `<tmp>/pi-atelier-guard-<uid>`. */
  outputDir?: string;
}

const DEFAULT_CONFIG: GuardConfig = { enabled: true };
const STATE_KEY = Symbol.for("pi-atelier.guard.config");

function parseConfig(raw: string | undefined): GuardConfig {
  if (!raw) return { ...DEFAULT_CONFIG };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  if (typeof value !== "object" || value === null) return { ...DEFAULT_CONFIG };
  const obj = value as Record<string, unknown>;
  const config: GuardConfig = { enabled: obj.enabled !== false };
  if (typeof obj.capTokens === "number" && Number.isFinite(obj.capTokens) && obj.capTokens > 0) {
    config.capTokens = Math.floor(obj.capTokens);
  }
  if (typeof obj.outputDir === "string" && path.isAbsolute(obj.outputDir)) config.outputDir = obj.outputDir;
  return config;
}

/**
 * Reads the configuration once per process and keeps it for later loads (`/reload` runs the factory again
 * after the variable is gone). The variable is always removed from `env` so that tools never inherit it.
 */
export function readGuardConfig(env: NodeJS.ProcessEnv = process.env): GuardConfig {
  const slot = globalThis as unknown as Record<symbol, GuardConfig | undefined>;
  const raw = env[GUARD_CONFIG_ENV];
  delete env[GUARD_CONFIG_ENV];
  if (raw !== undefined || !slot[STATE_KEY]) slot[STATE_KEY] = parseConfig(raw);
  return { ...(slot[STATE_KEY] as GuardConfig) };
}

/** Test helper. */
export function resetGuardConfigForTests(): void {
  delete (globalThis as unknown as Record<symbol, unknown>)[STATE_KEY];
}

const HEAD_TOOLS = new Set(["read", "grep", "find", "ls"]);

/** How a tool's output is cut; undefined for tools the guard leaves alone (web tools budget themselves). */
export function guardModeFor(toolName: string): TruncationMode | undefined {
  if (toolName === "bash") return "headTail";
  if (HEAD_TOOLS.has(toolName) || toolName.startsWith("mcp__")) return "head";
  return undefined;
}

export function capTokensFor(config: GuardConfig, contextWindow: number | undefined): number {
  if (config.capTokens !== undefined && config.capTokens > 0) return config.capTokens;
  return toolOutputCapTokens(contextWindow && contextWindow > 0 ? contextWindow : PI_DEFAULT_CONTEXT_WINDOW);
}

// ---------------------------------------------------------------------------------------------------------
// Full output files
// ---------------------------------------------------------------------------------------------------------

export class FullOutputStore {
  private dir: string | undefined;

  constructor(private readonly preferred?: string) {}

  /** A private folder: created 0700, must be a real directory owned by us (not a planted symlink). */
  private folder(): string {
    if (this.dir) return this.dir;
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    const candidate = this.preferred ?? path.join(os.tmpdir(), `pi-atelier-guard-${uid ?? "user"}`);
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(candidate);
      const ours = stat.isDirectory() && !stat.isSymbolicLink() && (uid === undefined || stat.uid === uid);
      if (!ours) throw new Error("not a private directory");
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) fs.chmodSync(candidate, 0o700);
      this.dir = candidate;
    } catch {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-atelier-guard-"));
    }
    return this.dir;
  }

  /** True when `file` is inside the store (a `read` of a saved output must not be saved again). */
  contains(file: string): boolean {
    const dir = this.folder();
    const rel = path.relative(dir, path.resolve(file));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  /** Saves `text` with mode 0600 and returns the path; undefined when it cannot be written. */
  save(text: string, toolName: string): string | undefined {
    try {
      const safeTool = toolName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
      const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${safeTool}-${Math.random().toString(36).slice(2, 8)}.txt`;
      const file = path.join(this.folder(), name);
      fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return file;
    } catch {
      return undefined;
    }
  }

  /** Deletes saved outputs older than `maxAgeMs` (best effort). */
  prune(maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now()): void {
    try {
      const dir = this.folder();
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".txt")) continue;
        const file = path.join(dir, name);
        try {
          if (now - fs.statSync(file).mtimeMs > maxAgeMs) fs.rmSync(file, { force: true });
        } catch {
          // another process removed it
        }
      }
    } catch {
      // nothing to prune
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Truncation
// ---------------------------------------------------------------------------------------------------------

export interface ContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface TruncateInput {
  toolName: string;
  input: Record<string, unknown>;
  content: readonly ContentPart[];
  structuredContent?: unknown;
  capTokens: number;
  store: Pick<FullOutputStore, "save" | "contains">;
  /** Working directory, to resolve a relative `read` path. */
  cwd?: string;
}

export interface TruncateOutput {
  content: ContentPart[];
  /** Passed through unchanged: Pi drops it when a handler replaces `content` without it. */
  structuredContent?: unknown;
  keptTokens: number;
  totalTokens: number;
  fullPath?: string;
}

/** Cuts the text parts of a tool result to `capTokens`. Undefined when the tool is not guarded or fits. */
export function truncateToolResult(args: TruncateInput): TruncateOutput | undefined {
  const mode = guardModeFor(args.toolName);
  if (!mode) return undefined;
  const textParts = args.content.filter((part) => part.type === "text" && typeof part.text === "string");
  if (textParts.length === 0) return undefined;
  const full = textParts.map((part) => part.text as string).join("\n");
  const cut = truncateToTokens(full, args.capTokens, mode);
  if (!cut.truncated) return undefined;

  // A `read` of a file the guard saved earlier points back at that file instead of saving another copy.
  let fullPath: string | undefined;
  const readPath = args.toolName === "read" && typeof args.input.path === "string" ? args.input.path : undefined;
  const resolvedRead = readPath ? path.resolve(args.cwd ?? process.cwd(), readPath) : undefined;
  if (resolvedRead && args.store.contains(resolvedRead)) fullPath = resolvedRead;
  else fullPath = args.store.save(full, args.toolName);

  const marker = formatTruncationMarker(cut.keptTokens, cut.totalTokens, fullPath);
  const text =
    mode === "headTail"
      ? `${cut.head}${cut.head.endsWith("\n") || cut.head === "" ? "" : "\n"}${marker}\n${cut.tail}`
      : `${cut.head}${cut.head.endsWith("\n") ? "" : "\n"}\n${marker}`;

  const content: ContentPart[] = [];
  let placed = false;
  for (const part of args.content) {
    if (part.type === "text" && typeof part.text === "string") {
      if (!placed) content.push({ type: "text", text });
      placed = true;
    } else {
      content.push(part);
    }
  }
  const out: TruncateOutput = { content, keptTokens: estimateTokens(text), totalTokens: cut.totalTokens };
  if (fullPath) out.fullPath = fullPath;
  if (args.structuredContent !== undefined) out.structuredContent = args.structuredContent;
  return out;
}
