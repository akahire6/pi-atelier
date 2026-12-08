// Real paths for approval decisions (docs/design/core.md §5): Pi writes and reads with `fs` calls that follow
// symbolic links, so "inside the workspace" and "protected" must be judged on where a path really leads.

import fs from "node:fs";
import path from "node:path";
import type { FsView } from "@shared/treeScan";

/**
 * The real path of `absolute` with symbolic links resolved: of the path itself, or for a path that does not exist
 * yet, of its nearest existing parent with the remaining names appended. Undefined when where it leads cannot be
 * told: only a missing name (`ENOENT`, `ENOTDIR`) lets the parent decide; a link loop, a path too long, a folder that
 * cannot be read or a dangling link (writing through it creates its target) cannot be resolved, and the policy asks.
 * The bridge has the same function (src/pi-extensions/bridge/policy.ts).
 */
export function realPathOf(absolute: string): string | undefined {
  let current = absolute;
  const rest: string[] = [];
  for (let depth = 0; depth < 1024; depth++) {
    try {
      const real = fs.realpathSync.native(current);
      if (rest.length === 0) return real;
      // Only the root exists: no link can redirect the path, so it is its own real path. Kept as written, so a
      // drive-less /w/a.ts does not become C:\w\a.ts on Windows (the policy compares it with the text).
      if (path.dirname(current) === current) return absolute;
      return path.join(real, ...[...rest].reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || isLink(current)) return undefined;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      rest.push(path.basename(current));
      current = parent;
    }
  }
  return undefined;
}

/** True when `absolute` itself is a symbolic link (not followed). */
function isLink(absolute: string): boolean {
  try {
    return fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    return false;
  }
}

/**
 * The file system as the approval policy reads it (`FsView`, security audit A-6, A-7): what a shell glob expands to,
 * whether a recursive search reaches a secret, which name Pi's `read` opens. Synchronous like `realPathOf`; never
 * throws.
 */
export const nodeFsView: FsView = {
  kind(absolute) {
    try {
      const st = fs.statSync(absolute, { throwIfNoEntry: false });
      if (st === undefined) return undefined;
      return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
    } catch {
      return undefined;
    }
  },
  list(absolute) {
    try {
      return fs.readdirSync(absolute, { withFileTypes: true }).map((d) => ({
        name: d.name,
        kind: d.isSymbolicLink() ? "link" : d.isDirectory() ? "dir" : d.isFile() ? "file" : "other",
      }));
    } catch {
      return undefined;
    }
  },
  readText(absolute) {
    try {
      const st = fs.statSync(absolute, { throwIfNoEntry: false });
      if (st === undefined || !st.isFile() || st.size > IGNORE_FILE_MAX_BYTES) return undefined;
      return fs.readFileSync(absolute, "utf8");
    } catch {
      return undefined;
    }
  },
};

/** Ignore files larger than this are not read (their rules are then not followed, which only reads more). */
const IGNORE_FILE_MAX_BYTES = 256 * 1024;

/** `view` that answers "missing" wherever `allowed` says no (network paths, security audit B-1). */
export function guardFsView(view: FsView, allowed: (absolute: string) => boolean): FsView {
  return {
    kind: (p) => (allowed(p) ? view.kind(p) : undefined),
    list: (p) => (allowed(p) ? view.list(p) : undefined),
    readText: (p) => (allowed(p) ? view.readText(p) : undefined),
  };
}
