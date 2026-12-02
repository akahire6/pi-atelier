// What MCP management needs from the rest of the host. `io.ts` implements these on top of the shared
// modules in src/host/services/config and src/host/services/piCli.ts; tests pass fakes.
// Nothing here imports `vscode`.

import type { ApplyResult, ConfigProposal } from "@shared/proposals";

/** A configuration file as read from disk. */
export interface FileSnapshot {
  path: string;
  exists: boolean;
  /** "" when the file does not exist. */
  text: string;
  /** SHA-256 hex of `text`, or null when the file does not exist. */
  hash: string | null;
}

/** A JSON path inside a document (object keys and array indexes). */
export type JsonPath = (string | number)[];

/** Reading, minimal edits and consented writes of Pi's configuration files. */
export interface McpConfigIo {
  read(path: string): Promise<FileSnapshot>;
  /**
   * Sets `value` at `path` with a minimal text edit that keeps everything else (unknown keys, formatting).
   * `undefined` removes the property. Missing parent objects are created. Throws when the text does not parse.
   */
  edit(text: string, path: JsonPath, value: unknown): string;
  /**
   * Shows the proposal as a diff and asks Save / Cancel; on Save writes `proposal.after` after re-checking
   * `proposal.baseHash` (backup, temp file + rename). Cancel resolves `{ ok: false, reason: "declined" }`.
   */
  applyWithConsent(proposal: ConfigProposal): Promise<ApplyResult>;
  /** Writes a proposal the user already accepted elsewhere (the settings webview's Apply button). */
  applyConsented(proposal: ConfigProposal): Promise<ApplyResult>;
  /**
   * Rollback after Pi rejected a written file: puts `proposal.before` back (or removes a file the proposal
   * created) if the file still holds `proposal.after`. Resolves false when that did not happen.
   */
  revert(proposal: ConfigProposal): Promise<boolean>;
}

export interface PiCliRunResult {
  /** Exit code; null when killed or never started. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not be started (pi not found, spawn error). */
  spawnError?: string;
}

export interface PiCliRunOptions {
  cwd: string;
  /** Extra environment (MCP variables from SecretStorage), over Pi's normal environment. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Each line Pi writes to stdout or stderr, as it arrives. */
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  signal?: AbortSignal;
}

/** Runs `pi` subcommands. Never rejects on a non-zero exit code. */
export interface McpPiCli {
  run(args: string[], options: PiCliRunOptions): Promise<PiCliRunResult>;
}

/** SecretStorage for MCP environment variables. Values never leave the host. */
export interface McpSecretStore {
  get(variable: string): Promise<string | undefined>;
  set(variable: string, value: string): Promise<void>;
  delete(variable: string): Promise<void>;
  /** Names of the variables stored so far. */
  names(): string[];
}
