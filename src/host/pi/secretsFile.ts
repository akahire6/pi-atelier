// Hands our secrets to a Pi launch without putting them in Pi's environment (docs/design/services.md §5.8).
//
// A process's original environment block stays readable by its children (`ps eww $PPID` on macOS,
// `/proc/$PPID/environ` on Linux) even after the process deletes the variable, so the bridge token and the web
// tool keys go through a one-time file instead:
//
//   handOff(env)   moves the secret variables of a launch environment into a new JSON file (mode 0600) in a
//                  private folder (mode 0700) this host owns, and returns the environment with only the file's
//                  path (`PIA_SECRETS_FILE`) in their place, plus `dispose()` that deletes the file.
//   disposeAll()   deletes the folder and anything left in it (extension shutdown, process exit). Synchronous.
//
// The bundled extensions read the file at load, before any tool can run, and delete it
// (src/pi-extensions/common/secretsFile.ts, which duplicates the variable name and the format). The caller
// deletes it again once Pi answered `get_state` (`dispose()`), so a file is never left behind by a Pi that failed
// to start. Values are never logged.
//
// MCP variables from SecretStorage are NOT handed over this way: Pi resolves `${VAR}` in mcp.json from its own
// environment when it connects, so they have to stay in the environment (docs/design/services.md §6.4).

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRIDGE_ENV } from "@shared/protocol/bridge";
import { WEB_ENV, WEB_PROVIDERS } from "@shared/web";
import type { Logger } from "../ports";

/** Environment variable with the path of the file. Same name in src/pi-extensions/common/secretsFile.ts. */
export const SECRETS_FILE_ENV = "PIA_SECRETS_FILE";

/**
 * Launch variables that travel in the file: the bridge token, the project trust answer (the file's value wins over
 * the environment's in the bridge), the web keys and the SearXNG URL.
 */
export const HANDED_OVER_VARIABLES: readonly string[] = [
  BRIDGE_ENV.token,
  BRIDGE_ENV.projectTrust,
  ...WEB_PROVIDERS.map((id) => WEB_ENV[id].primary),
];

export interface HandedOverLaunch {
  /** The environment to launch Pi with. */
  env: Record<string, string>;
  /** Deletes the file (if Pi has not already). Idempotent; never throws. */
  dispose(): void;
}

export interface SecretsHandoff {
  handOff(env: Record<string, string>): Promise<HandedOverLaunch>;
  disposeAll(): void;
}

/** Splits a launch environment into what stays in the environment and what goes into the file. */
export function splitLaunchEnv(env: Record<string, string>): {
  env: Record<string, string>;
  secrets: Record<string, string>;
} {
  const kept: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (HANDED_OVER_VARIABLES.includes(name)) secrets[name] = value;
    else kept[name] = value;
  }
  return { env: kept, secrets };
}

/**
 * Whether a folder is still the private one we made: a real folder (not a link), ours, and closed to everyone else.
 * The temporary folder may have been cleaned up and its name taken by someone else, who could then swap the files
 * Pi reads (audit 2026-12-08, I-5). Owner and mode are not checked on Windows, where they mean nothing.
 */
export function isPrivateFolder(
  stat: fs.Stats | undefined,
  uid: number | null = process.getuid ? process.getuid() : null,
): boolean {
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return false;
  if (uid === null) return true;
  return stat.uid === uid && (stat.mode & 0o077) === 0;
}

export function createSecretsHandoff(options: { logger: Logger; tmpRoot?: string }): SecretsHandoff {
  const tmpRoot = options.tmpRoot ?? os.tmpdir();
  let folder: string | undefined;

  const privateFolder = async (): Promise<string> => {
    if (folder) {
      const stat = await fs.promises.lstat(folder).catch(() => undefined);
      if (isPrivateFolder(stat)) return folder;
      if (stat) options.logger.warn(`the private folder ${folder} changed owner, mode or type; using a new one`);
    }
    // mkdtemp creates the folder with mode 0700; chmod again in case a umask or the platform differs.
    folder = await fs.promises.mkdtemp(path.join(tmpRoot, "pi-atelier-"));
    await fs.promises.chmod(folder, 0o700).catch(() => undefined);
    return folder;
  };

  return {
    async handOff(env) {
      const split = splitLaunchEnv(env);
      if (Object.keys(split.secrets).length === 0) return { env: split.env, dispose: () => {} };
      const dir = await privateFolder();
      const file = path.join(dir, `${randomBytes(16).toString("hex")}.json`);
      // `wx`: never write through something that is already there.
      await fs.promises.writeFile(file, JSON.stringify({ v: 1, env: split.secrets }), { mode: 0o600, flag: "wx" });
      let disposed = false;
      return {
        env: { ...split.env, [SECRETS_FILE_ENV]: file },
        dispose: () => {
          if (disposed) return;
          disposed = true;
          try {
            fs.rmSync(file, { force: true });
          } catch (error) {
            options.logger.warn(`could not delete the one-time secrets file ${file}: ${String(error)}`);
          }
        },
      };
    },
    disposeAll() {
      if (!folder) return;
      try {
        fs.rmSync(folder, { recursive: true, force: true });
      } catch {
        // Best effort at shutdown.
      }
      folder = undefined;
    },
  };
}
