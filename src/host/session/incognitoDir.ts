// Private temporary folders of incognito chats (core.md §9.6). An incognito chat's Pi gets its folder as TMPDIR
// (TMP and TEMP too), so Pi's saved shell output, MCP resources and the temporary files of the commands it runs land
// there; the output guard saves full outputs there as well. The folder is deleted when the chat closes, when the
// extension host stops, and, after a crash, by the next window's sweep once the process that made it is gone.
//
//   <tmp>/pi-atelier-incognito-<uid>/        0700, must be a real directory we own
//     c-XXXXXX/                              0700, one per chat
//       owner.json                           { "v": 1, "pid": <extension host pid> }
//
// No `vscode` import.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncognitoFolder, IncognitoFolders } from "../ports";

export const INCOGNITO_ROOT_PREFIX = "pi-atelier-incognito-";
export const OWNER_FILE = "owner.json";
/** A folder without a readable owner file is left alone for this long (it may be being created). */
const UNOWNED_GRACE_MS = 60 * 60 * 1000;

export interface IncognitoFoldersOptions {
  /** Default `os.tmpdir()`. */
  tmpRoot?: string;
  /** This process (default `process.pid`). */
  pid?: number;
  /** Whether a process is running (default: `process.kill(pid, 0)`). */
  isAlive?(pid: number): boolean;
  now?(): number;
}

export interface IncognitoFoldersHandle extends IncognitoFolders {
  /** The root folder (created on first use). */
  root(): string;
  /** Deletes the folders whose owner process is gone (left by a crash). Resolves with how many were deleted. */
  sweep(): Promise<number>;
  /** Deletes every folder this process made and has not deleted yet (the extension host stops). */
  disposeAllSync(): void;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function createIncognitoFolders(options: IncognitoFoldersOptions = {}): IncognitoFoldersHandle {
  const tmpRoot = options.tmpRoot ?? os.tmpdir();
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? processAlive;
  const now = options.now ?? Date.now;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const rootPath = path.join(tmpRoot, `${INCOGNITO_ROOT_PREFIX}${uid ?? "user"}`);
  const live = new Set<string>();

  /** The root, created 0700. Refuses anything that is not a real directory of ours (a planted link). */
  const ensureRoot = (): string => {
    fs.mkdirSync(rootPath, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(rootPath);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
      throw new Error(`${rootPath} is not a private folder`);
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) fs.chmodSync(rootPath, 0o700);
    return rootPath;
  };

  const remove = async (dir: string): Promise<void> => {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  };

  return {
    root: () => rootPath,

    async create(): Promise<IncognitoFolder> {
      const root = ensureRoot();
      // mkdtemp creates the folder 0700; chmod again in case the platform differs.
      const dir = await fs.promises.mkdtemp(path.join(root, "c-"));
      live.add(dir);
      try {
        await fs.promises.chmod(dir, 0o700).catch(() => undefined);
        await fs.promises.writeFile(path.join(dir, OWNER_FILE), JSON.stringify({ v: 1, pid }), {
          mode: 0o600,
          flag: "wx",
        });
      } catch (error) {
        live.delete(dir);
        await remove(dir);
        throw error;
      }
      let disposed = false;
      return {
        path: dir,
        async dispose() {
          if (disposed) return;
          disposed = true;
          await remove(dir);
          live.delete(dir);
        },
      };
    },

    async sweep(): Promise<number> {
      let entries: string[];
      try {
        const stat = fs.lstatSync(rootPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return 0;
        entries = await fs.promises.readdir(rootPath);
      } catch {
        return 0;
      }
      let removed = 0;
      for (const name of entries) {
        const dir = path.join(rootPath, name);
        if (live.has(dir)) continue;
        try {
          const stat = await fs.promises.lstat(dir);
          if (!stat.isDirectory()) {
            // Nothing else belongs here; a link is removed without being followed.
            await fs.promises.rm(dir, { force: true });
            continue;
          }
          const owner = await readOwner(dir);
          const gone = owner === undefined ? now() - stat.mtimeMs > UNOWNED_GRACE_MS : owner !== pid && !isAlive(owner);
          if (!gone) continue;
          await remove(dir);
          removed++;
        } catch {
          // Another window removed it, or it is not ours to judge.
        }
      }
      return removed;
    },

    disposeAllSync(): void {
      for (const dir of live) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best effort at shutdown; the next sweep removes it.
        }
      }
      live.clear();
    },
  };
}

async function readOwner(dir: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(path.join(dir, OWNER_FILE), "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}
