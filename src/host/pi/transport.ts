// Byte transport to one Pi process: spawn without a shell, strict JSONL framing of stdout, backpressure-aware
// writes, a bounded stderr tail, and an ordered shutdown (core.md 3.4, 10.3).
//
// The RPC client depends only on the `PiTransport` interface, so a relay process (core.md 9.4) can later
// replace the child process without touching correlation or dispatch.

import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { DEFAULT_MAX_RECORD_BYTES, JsonlDecoder, type JsonlItem } from "@shared/protocol/jsonl";
import type { Unsubscribe } from "../ports";

export interface TransportExit {
  code: number | null;
  signal: string | null;
  /** Set when the process could not be started or the stream failed (for example ENOENT). */
  error?: Error;
}

export interface ShutdownTimings {
  /** How long to wait after closing stdin before sending SIGTERM. */
  graceMs?: number;
  /** How long to wait after SIGTERM before sending SIGKILL. */
  terminateMs?: number;
}

export const DEFAULT_SHUTDOWN: Required<ShutdownTimings> = { graceMs: 3_000, terminateMs: 2_000 };

/** One Pi process as a stream of decoded stdout items. */
export interface PiTransport {
  /** Process id, when known. */
  readonly pid: number | undefined;
  /** Set once the process has exited. */
  readonly exit: TransportExit | undefined;
  /**
   * Queues text for stdin. Writes are delivered in order; when stdin reports backpressure, later writes wait
   * for `drain`. Returns false (and drops the text) once stdin is closed or the process has exited.
   */
  write(text: string): boolean;
  /** Ends stdin after everything queued has been written (Pi's orderly shutdown request). */
  closeInput(): void;
  /** Decoded stdout items, delivered synchronously in stdout order. */
  onItem(listener: (item: JsonlItem) => void): Unsubscribe;
  /** stderr, one line at a time (without the line terminator and ANSI escapes). */
  onStderrLine(listener: (line: string) => void): Unsubscribe;
  /** Fires once, after the last stdout item has been delivered. */
  onExit(listener: (exit: TransportExit) => void): Unsubscribe;
  /** The last lines of stderr, joined with LF. */
  stderrTail(): string;
  /** Close stdin → wait → terminate → wait → kill. Resolves when the process is gone. Idempotent. */
  shutdown(timings?: ShutdownTimings): Promise<TransportExit>;
  /** Kills the process immediately. */
  kill(): void;
}

/** The OS-level handle a transport drives. `spawnPiProcess` makes one from a child process. */
export interface ProcessHandle {
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable | null;
  /** Called once, after the process exited and its stdout has been fully read (or given up on). */
  onExit(listener: (exit: TransportExit) => void): void;
  /** `terminate` asks politely (SIGTERM); `kill` does not (SIGKILL). Windows: both kill the whole tree. */
  signal(kind: "terminate" | "kill"): void;
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** After `exit`, how long to wait for stdout to close (a grandchild may hold it open). Default 2000. */
  closeWaitMs?: number;
}

/**
 * Spawns a process without a shell. Arguments reach it verbatim, so nothing in them is ever interpreted.
 * Windows: `command` must be a real executable (`.exe`), never a `.cmd` / `.ps1` shim (see locator.ts).
 */
export function spawnPiProcess(command: string, args: readonly string[], options: SpawnOptions): ProcessHandle {
  const platform = options.platform ?? process.platform;
  const closeWaitMs = options.closeWaitMs ?? 2_000;
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });

  let exitListener: ((exit: TransportExit) => void) | undefined;
  let reported: TransportExit | undefined;
  const report = (exit: TransportExit) => {
    if (reported) return;
    reported = exit;
    exitListener?.(exit);
  };

  let exitInfo: TransportExit | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
    // Wait for `close` so every byte of stdout is delivered first, but do not wait forever: a grandchild
    // that inherited the pipe can keep it open after Pi itself is gone.
    closeTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      report(exitInfo ?? { code, signal });
    }, closeWaitMs);
  });
  child.once("close", (code, signal) => {
    if (closeTimer) clearTimeout(closeTimer);
    report(exitInfo ?? { code, signal });
  });
  child.once("error", (error) => {
    // `error` without a pid means the process never started (ENOENT, EACCES, EINVAL); no `exit` follows.
    if (child.pid === undefined) report({ code: null, signal: null, error });
  });

  const killTree = () => {
    if (child.pid === undefined) return;
    // UNTESTED on Windows: signals there end only the direct process, so the tree is killed with taskkill.
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    });
  };

  return {
    get pid() {
      return child.pid;
    },
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    onExit(listener) {
      exitListener = listener;
      if (reported) listener(reported);
    },
    signal(kind) {
      if (reported) return;
      if (platform === "win32") {
        killTree();
        return;
      }
      try {
        child.kill(kind === "terminate" ? "SIGTERM" : "SIGKILL");
      } catch {
        // Already gone.
      }
    },
  };
}

export interface TransportOptions {
  /** Largest stdout record accepted (bytes). Larger ones are reported as `overflow` items and skipped. */
  maxRecordBytes?: number;
  /** stderr lines kept for crash reports. Default 60. */
  stderrTailLines?: number;
}

const MAX_STDERR_LINE_CHARS = 4_000;
// ESC [ … final byte, and ESC ] … BEL / ESC \ (OSC). Built with fromCharCode to keep control characters out of the source.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

class Listeners<T> {
  private readonly entries = new Set<{ fn: (value: T) => void }>();
  add(fn: (value: T) => void): Unsubscribe {
    const entry = { fn };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }
  emit(value: T): void {
    for (const entry of [...this.entries]) {
      if (!this.entries.has(entry)) continue;
      entry.fn(value);
    }
  }
  clear(): void {
    this.entries.clear();
  }
}

/** Wraps a process handle into a `PiTransport`. */
export function createTransport(handle: ProcessHandle, options: TransportOptions = {}): PiTransport {
  const decoder = new JsonlDecoder({ maxRecordBytes: options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES });
  const tailLimit = Math.max(1, options.stderrTailLines ?? 60);
  const itemListeners = new Listeners<JsonlItem>();
  const stderrListeners = new Listeners<string>();
  const exitListeners = new Listeners<TransportExit>();

  let exit: TransportExit | undefined;
  let resolveExit: (exit: TransportExit) => void = () => {};
  const exited = new Promise<TransportExit>((resolve) => {
    resolveExit = resolve;
  });

  // --- stdout: strict LF framing on bytes ---------------------------------------------------------------
  const emitItems = (items: JsonlItem[]) => {
    for (const item of items) itemListeners.emit(item);
  };
  handle.stdout.on("data", (chunk: Buffer | string) => {
    emitItems(decoder.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));
  });
  handle.stdout.on("error", () => {
    // The exit handler reports the end of the process.
  });

  // --- stderr: bounded tail of text lines ----------------------------------------------------------------
  const tail: string[] = [];
  const stderrDecoder = new StringDecoder("utf8");
  let stderrPartial = "";
  const pushStderrLine = (raw: string) => {
    let line = stripAnsi(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    if (line.length > MAX_STDERR_LINE_CHARS) line = `${line.slice(0, MAX_STDERR_LINE_CHARS)}…`;
    tail.push(line);
    if (tail.length > tailLimit) tail.splice(0, tail.length - tailLimit);
    stderrListeners.emit(line);
  };
  const pushStderr = (text: string) => {
    stderrPartial += text;
    let index = stderrPartial.indexOf("\n");
    while (index !== -1) {
      pushStderrLine(stderrPartial.slice(0, index));
      stderrPartial = stderrPartial.slice(index + 1);
      index = stderrPartial.indexOf("\n");
    }
    // A runaway line without LF is cut so the buffer stays bounded.
    if (stderrPartial.length > MAX_STDERR_LINE_CHARS * 4) {
      pushStderrLine(stderrPartial);
      stderrPartial = "";
    }
  };
  handle.stderr?.on("data", (chunk: Buffer | string) => {
    pushStderr(typeof chunk === "string" ? chunk : stderrDecoder.write(chunk));
  });
  handle.stderr?.on("error", () => {});

  // --- stdin: ordered writes that honor backpressure -----------------------------------------------------
  const queue: string[] = [];
  let waitingForDrain = false;
  let inputClosed = false;
  let endRequested = false;
  const stdin = handle.stdin;
  stdin.on("error", () => {
    // EPIPE after the process died. The exit handler reports it; later writes are dropped.
    inputClosed = true;
    queue.length = 0;
  });
  const flush = () => {
    waitingForDrain = false;
    while (queue.length > 0) {
      if (inputClosed) {
        queue.length = 0;
        return;
      }
      const next = queue.shift() as string;
      if (!stdin.write(next)) {
        waitingForDrain = true;
        stdin.once("drain", flush);
        return;
      }
    }
    if (endRequested && !inputClosed) {
      inputClosed = true;
      stdin.end();
    }
  };

  handle.onExit((info) => {
    if (exit) return;
    // Deliver a final record that had no trailing LF before announcing the exit.
    emitItems(decoder.end());
    if (stderrPartial.length > 0) {
      pushStderrLine(stderrPartial);
      stderrPartial = "";
    }
    exit = info;
    inputClosed = true;
    queue.length = 0;
    exitListeners.emit(info);
    exitListeners.clear();
    resolveExit(info);
  });

  const waitForExit = (ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (exit) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), ms);
      void exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  let shutdownPromise: Promise<TransportExit> | undefined;

  const transport: PiTransport = {
    get pid() {
      return handle.pid;
    },
    get exit() {
      return exit;
    },
    write(text) {
      if (exit || inputClosed || endRequested) return false;
      if (waitingForDrain) {
        queue.push(text);
        return true;
      }
      if (!stdin.write(text)) {
        waitingForDrain = true;
        stdin.once("drain", flush);
      }
      return true;
    },
    closeInput() {
      if (endRequested || exit) return;
      endRequested = true;
      if (!waitingForDrain) flush();
    },
    onItem: (listener) => itemListeners.add(listener),
    onStderrLine: (listener) => stderrListeners.add(listener),
    onExit(listener) {
      if (exit) {
        const info = exit;
        queueMicrotask(() => listener(info));
        return () => {};
      }
      return exitListeners.add(listener);
    },
    stderrTail: () => tail.join("\n"),
    shutdown(timings = {}) {
      if (exit) return Promise.resolve(exit);
      shutdownPromise ??= (async () => {
        const graceMs = timings.graceMs ?? DEFAULT_SHUTDOWN.graceMs;
        const terminateMs = timings.terminateMs ?? DEFAULT_SHUTDOWN.terminateMs;
        transport.closeInput();
        if (await waitForExit(graceMs)) return exited;
        handle.signal("terminate");
        if (await waitForExit(terminateMs)) return exited;
        handle.signal("kill");
        return exited;
      })();
      return shutdownPromise;
    },
    kill() {
      if (!exit) handle.signal("kill");
    },
  };
  return transport;
}
