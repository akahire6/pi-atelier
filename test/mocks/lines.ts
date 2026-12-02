// LF-only line splitting for JSONL streams (test-local copy; production code uses the shared codec).
// Pi's RPC framing is strict: records end with "\n", an optional preceding "\r" is dropped, and
// U+2028 / U+2029 inside a JSON string are NOT record boundaries (which is why node:readline is unusable).
import { StringDecoder } from "node:string_decoder";

export interface LineSplitter {
  /** Feed a chunk; complete lines are delivered synchronously to the callback. */
  push(chunk: Buffer | string): void;
  /** Flush a trailing line that has no terminating LF. */
  end(): void;
}

export function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const drain = () => {
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      index = buffer.indexOf("\n");
    }
  };

  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      drain();
    },
    end() {
      buffer += decoder.end();
      drain();
      if (buffer.length > 0) {
        const rest = buffer;
        buffer = "";
        onLine(rest.endsWith("\r") ? rest.slice(0, -1) : rest);
      }
    },
  };
}

/** Attaches a splitter to a readable stream. Returns a function that detaches it. */
export function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  const splitter = createLineSplitter(onLine);
  const onData = (chunk: Buffer | string) => splitter.push(chunk);
  const onEnd = () => splitter.end();
  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}

/** One JSON record per line. Mirrors Pi's serializer: plain JSON.stringify plus LF. */
export function toJsonLine(record: unknown): string {
  return `${JSON.stringify(record)}\n`;
}
