// The host's one-time secrets file (docs/design/services.md §5.8), shared by the bundled extensions.
//
// A process's original environment block stays readable by its children (`ps eww $PPID` on macOS,
// `/proc/$PPID/environ` on Linux) even after `delete process.env.X`, so the host does not put the bridge token
// or the web keys in Pi's environment. It writes them to a JSON file (mode 0600, in a private 0700 folder) and
// passes only the file's path as `PIA_SECRETS_FILE`. The first bundled extension that loads reads the file,
// deletes it and removes the variable, before any tool can run; the host deletes the file too once Pi answered
// `get_state`. The values are kept on `globalThis` under a registered symbol (every bundled extension and every
// reload resolves the same slot) until the extension that owns a variable takes it.
//
// File format: { "v": 1, "env": { "<NAME>": "<value>", … } } with names `PIA_[A-Z0-9_]+`.
// The name `PIA_SECRETS_FILE` is duplicated in src/host/pi/secretsFile.ts (the two areas may not import each other).

import fs from "node:fs";
import path from "node:path";

export const SECRETS_FILE_ENV = "PIA_SECRETS_FILE";

/** Larger files are not ours. */
const MAX_FILE_BYTES = 64 * 1024;
const NAME = /^PIA_[A-Z0-9_]+$/;
const SLOT_KEY = Symbol.for("pi-atelier.secrets-file.v1");

type Env = Record<string, string | undefined>;

export interface SecretsFileIo {
  read(file: string): string | undefined;
  remove(file: string): void;
}

/**
 * Whether a file or folder is this user's and closed to everyone else. The host makes both so; anything else was
 * made or swapped by someone else, who would then choose the bridge token or the project trust answer (audit
 * 2026-12-08, I-5). Not checked on Windows, where owner and mode bits mean nothing.
 */
export function isPrivateEntry(stat: fs.Stats, uid: number | null = process.getuid ? process.getuid() : null): boolean {
  if (uid === null) return true;
  return stat.uid === uid && (stat.mode & 0o077) === 0;
}

const nodeIo: SecretsFileIo = {
  read(file) {
    let fd: number | undefined;
    try {
      // Never through a link, never waiting on a pipe; then checked on the open file itself.
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || !isPrivateEntry(stat)) return undefined;
      const folder = fs.lstatSync(path.dirname(file));
      if (!folder.isDirectory() || !isPrivateEntry(folder)) return undefined;
      return fs.readFileSync(fd, "utf8");
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  },
  remove(file) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // The host deletes it as well.
    }
  },
};

/** The variables of a secrets file, or an empty object when it is not one. */
export function parseSecretsFile(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const { v, env } = parsed as { v?: unknown; env?: unknown };
  if (v !== 1 || typeof env !== "object" || env === null) return {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (NAME.test(name) && typeof value === "string") out[name] = value;
  }
  return out;
}

function slotOf(slot: object): Map<string, string> {
  const store = slot as Record<symbol, Map<string, string> | undefined>;
  let values = store[SLOT_KEY];
  if (!values) {
    values = new Map();
    Object.defineProperty(slot, SLOT_KEY, { value: values, configurable: true, enumerable: false, writable: true });
  }
  return values;
}

/**
 * Reads the secrets file named in `env` (if any) into the process-wide slot, deleting the file and the variable.
 * Safe to call from every extension, any number of times.
 */
export function loadSecretsFile(env: Env = process.env, slot: object = globalThis, io: SecretsFileIo = nodeIo): void {
  const file = env[SECRETS_FILE_ENV];
  delete env[SECRETS_FILE_ENV];
  if (!file) return;
  const text = io.read(file);
  io.remove(file);
  if (text === undefined) return;
  const values = slotOf(slot);
  for (const [name, value] of Object.entries(parseSecretsFile(text))) values.set(name, value);
}

/**
 * The handed-over values of `names` (loading the file first when it is still there). They are removed from the
 * slot: the caller keeps what it needs in its own process-wide state.
 */
export function takeHandedOver(
  names: readonly string[],
  env: Env = process.env,
  slot: object = globalThis,
  io: SecretsFileIo = nodeIo,
): Record<string, string> {
  loadSecretsFile(env, slot, io);
  const values = slotOf(slot);
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = values.get(name);
    if (value !== undefined) out[name] = value;
    values.delete(name);
  }
  return out;
}
