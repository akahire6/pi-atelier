// Pi's project trust, read from `<agentDir>/trust.json`. Read only: Pi writes this file (through the
// bridge's `project_trust` handler), we never do. Mirrors ProjectTrustStore in
// node_modules/@earendil-works/pi-coding-agent/dist/core/trust-manager.js: the nearest folder (the
// project itself, then its parents) with a `true` / `false` decision wins.

import fs from "node:fs";
import path from "node:path";

export type ProjectTrust = boolean | null;

function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export interface TrustReadResult {
  /** true / false from the nearest decision; null when undecided (Pi's RPC mode then treats it as untrusted). */
  trusted: ProjectTrust;
  /** The folder whose decision applies. */
  decidedAt?: string;
  /** trust.json exists but cannot be read. */
  error?: string;
}

/** Pi's decision for `cwd`. */
export function readProjectTrust(agentDir: string, cwd: string): TrustReadResult {
  const file = path.join(path.resolve(agentDir), "trust.json");
  let data: Record<string, unknown>;
  try {
    if (!fs.existsSync(file)) return { trusted: null };
    const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { trusted: null, error: "expected an object" };
    }
    data = parsed as Record<string, unknown>;
  } catch (error) {
    return { trusted: null, error: error instanceof Error ? error.message : String(error) };
  }
  let current = canonical(cwd);
  for (;;) {
    const value = data[current];
    if (value === true || value === false) return { trusted: value, decidedAt: current };
    const parent = path.dirname(current);
    if (parent === current) return { trusted: null };
    current = parent;
  }
}
