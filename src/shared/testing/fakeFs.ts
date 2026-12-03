// An in-memory file tree for tests of decisions that look at the disk (`FsView`, `PathContext.realPath`).

import { type DirEntry, type FsView, parentPath } from "@shared/treeScan";

/** A string is a file with that content, null an empty folder, `{ link }` a symbolic link to an absolute path. */
export type FakeNode = string | null | { link: string };

export interface FakeFs extends FsView {
  /** Like the host's `realPathOf`: links resolved; for a missing path, its nearest existing parent plus the rest. */
  realPath(absolute: string): string | undefined;
}

/** POSIX paths only. Folders above every given path are created. */
export function fakeFs(nodes: Record<string, FakeNode>): FakeFs {
  const all = new Map<string, FakeNode>();
  for (const [path, node] of Object.entries(nodes)) {
    all.set(path, node);
    for (let p = parentPath(path); !all.has(p); p = parentPath(p)) {
      all.set(p, null);
      if (p === "/") break;
    }
  }
  if (!all.has("/")) all.set("/", null);

  /** The real path of an existing path, or the real path of the existing part plus the missing rest. */
  const walk = (path: string, hops: number): { real: string; exists: boolean } | undefined => {
    if (hops > 40) return undefined;
    const parts = path.split("/").filter((s) => s !== "" && s !== ".");
    let current = "/";
    for (const [k, part] of parts.entries()) {
      if (part === "..") {
        current = parentPath(current);
        continue;
      }
      const next = current === "/" ? `/${part}` : `${current}/${part}`;
      const node = all.get(next);
      if (node === undefined) {
        const rest = parts.slice(k).join("/");
        return { real: current === "/" ? `/${rest}` : `${current}/${rest}`, exists: false };
      }
      if (node !== null && typeof node === "object") {
        const target = walk(node.link, hops + 1);
        if (target === undefined || !target.exists) return undefined;
        current = target.real;
      } else current = next;
    }
    return { real: current, exists: true };
  };
  const resolve = (path: string) => {
    const r = walk(path, 0);
    return r?.exists === true ? r.real : undefined;
  };
  const childrenOf = (dir: string): DirEntry[] => {
    const out: DirEntry[] = [];
    for (const [path, node] of all) {
      if (path === dir || parentPath(path) !== dir) continue;
      const name = path.slice(dir === "/" ? 1 : dir.length + 1);
      out.push({ name, kind: typeof node === "string" ? "file" : node === null ? "dir" : "link" });
    }
    return out;
  };
  return {
    kind(path) {
      const real = resolve(path);
      if (real === undefined) return undefined;
      return typeof all.get(real) === "string" ? "file" : "dir";
    },
    list(path) {
      const real = resolve(path);
      if (real === undefined || all.get(real) !== null) return undefined;
      return childrenOf(real);
    },
    readText(path) {
      const real = resolve(path);
      const node = real === undefined ? undefined : all.get(real);
      return typeof node === "string" ? node : undefined;
    },
    realPath(path) {
      return walk(path, 0)?.real;
    },
  };
}
