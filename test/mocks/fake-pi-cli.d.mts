import type { Readable, Writable } from "node:stream";

export interface RunFakePiOptions {
  input: Readable;
  output: Writable;
  errorOutput?: Writable;
  script?: unknown;
  exit: (code: number | null, signal: string | null) => void;
  argv?: string[];
  env?: Record<string, string | undefined>;
}

export interface FakePiController {
  /** Every parsed command received so far (including extension_ui_response records). */
  received: Array<Record<string, unknown>>;
  kill(signal?: string): void;
}

export function runFakePi(options: RunFakePiOptions): FakePiController;
