// Real paths for approval decisions (docs/design/core.md §5): Pi writes and reads with `fs` calls that follow
// symbolic links, so "inside the workspace" and "protected" must be judged on where a path really leads.

import fs from "node:fs";
import path from "node:path";

/**
 * The real path of `absolute` with symbolic links resolved: of the path itself, or for a path that does not exist
 * yet, of its nearest existing parent with the remaining names appended. Undefined when nothing can be resolved.
 */
export function realPathOf(absolute: string): string | undefined {
  let current = absolute;
  const rest: string[] = [];
  for (let depth = 0; depth < 1024; depth++) {
    try {
      const real = fs.realpathSync.native(current);
      return rest.length === 0 ? real : path.join(real, ...[...rest].reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      rest.push(path.basename(current));
      current = parent;
    }
  }
  return undefined;
}
