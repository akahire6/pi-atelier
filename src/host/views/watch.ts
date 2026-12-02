// File watching for the session views: `fs.watch` on a file or directory, plus a small debouncer.
// Session files live outside the workspace (under Pi's agent dir), so VS Code's workspace watcher is not used.
// No `vscode` import.

import fs from "node:fs";

export interface WatchHandle {
  /** True once the watcher stopped (closed, or its target went away). */
  readonly closed: boolean;
  close(): void;
}

/**
 * Watches `target` and calls `onChange` (possibly many times per change). Returns undefined when the target
 * cannot be watched (it does not exist, or the platform refuses); the caller retries later.
 */
export type WatchFn = (target: string, onChange: () => void) => WatchHandle | undefined;

export const nodeWatch: WatchFn = (target, onChange) => {
  try {
    const watcher = fs.watch(target, { persistent: false }, () => onChange());
    const handle = {
      closed: false,
      close: () => {
        if (handle.closed) return;
        handle.closed = true;
        watcher.close();
      },
    };
    // The target was deleted or became unreadable: stop, and let the owner set it up again on its next refresh.
    watcher.on("error", () => {
      handle.close();
      onChange();
    });
    return handle;
  } catch {
    return undefined;
  }
};

/** Never watches anything (tests, or when watching is not wanted). */
export const noWatch: WatchFn = () => undefined;

/** Runs `fn` once, `ms` after the last `trigger()`. */
export class Debouncer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly ms: number,
    private readonly fn: () => void,
  ) {}

  trigger(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.fn();
    }, this.ms);
  }

  get pending(): boolean {
    return this.timer !== undefined;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
