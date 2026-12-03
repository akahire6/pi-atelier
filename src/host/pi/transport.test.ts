import type { JsonlItem } from "@shared/protocol/jsonl";
import { describe, expect, it } from "vitest";
import { createTransport, type PiTransport, spawnPiProcess, stripAnsi, type TransportExit } from "./transport";

const posixOnly = it.skipIf(process.platform === "win32");

/** Runs a small Node program as the "Pi" process. */
function nodeTransport(program: string, options: { stderrTailLines?: number } = {}): PiTransport {
  const handle = spawnPiProcess(process.execPath, ["-e", program], { cwd: process.cwd(), env: process.env });
  return createTransport(handle, options);
}

function collect(transport: PiTransport): { items: JsonlItem[]; exit: Promise<TransportExit> } {
  const items: JsonlItem[] = [];
  transport.onItem((item) => items.push(item));
  const exit = new Promise<TransportExit>((resolve) => transport.onExit(resolve));
  return { items, exit };
}

const ECHO = "process.stdin.pipe(process.stdout)";

describe("transport", () => {
  it("frames stdout on LF only, honoring stdin backpressure for large writes", async () => {
    const transport = nodeTransport(ECHO);
    const { items, exit } = collect(transport);
    const separator = String.fromCharCode(0x2028);
    const payload = `x${separator}y`.repeat(5_000); // ~15 KB per record, 4 MB in total
    for (let i = 0; i < 300; i++) {
      expect(transport.write(`${JSON.stringify({ type: "echo", i, payload })}\n`)).toBe(true);
    }
    transport.closeInput();
    expect(transport.write("late\n")).toBe(false);
    const info = await exit;
    expect(info.code).toBe(0);
    expect(items).toHaveLength(300);
    items.forEach((item, i) => {
      expect(item.kind).toBe("record");
      if (item.kind === "record") {
        expect((item.value as { i: number }).i).toBe(i);
        expect((item.value as { payload: string }).payload).toBe(payload);
      }
    });
  });

  it("delivers a final record without LF before the exit", async () => {
    const transport = nodeTransport('process.stdout.write(\'{"type":"a"}\\n{"type":"b"}\')');
    const order: string[] = [];
    transport.onItem((item) => order.push(item.kind === "record" ? (item.value as { type: string }).type : item.kind));
    const exit = new Promise<TransportExit>((resolve) =>
      transport.onExit((info) => {
        order.push("exit");
        resolve(info);
      }),
    );
    await exit;
    expect(order).toEqual(["a", "b", "exit"]);
    // A late subscriber still hears about the exit.
    const late = await new Promise<TransportExit>((resolve) => transport.onExit(resolve));
    expect(late.code).toBe(0);
  });

  it("reports garbage and oversize records as items instead of failing", async () => {
    const big = "y".repeat(5_000);
    const handle = spawnPiProcess(
      process.execPath,
      [
        "-e",
        `process.stdout.write("not json\\n" + JSON.stringify({type:"big",big:"${big}"}) + "\\n{\\"type\\":\\"ok\\"}\\n")`,
      ],
      { cwd: process.cwd(), env: process.env },
    );
    const transport = createTransport(handle, { maxRecordBytes: 1_024 });
    const { items, exit } = collect(transport);
    await exit;
    expect(items.map((item) => item.kind)).toEqual(["invalid", "overflow", "record"]);
  });

  it("keeps a bounded, ANSI-free stderr tail", async () => {
    const transport = nodeTransport(
      "for (let i = 0; i < 200; i++) process.stderr.write('\\u001b[31mline ' + i + '\\u001b[0m\\r\\n'); process.stderr.write('partial')",
      { stderrTailLines: 5 },
    );
    const lines: string[] = [];
    transport.onStderrLine((line) => lines.push(line));
    const { exit } = collect(transport);
    await exit;
    expect(lines).toHaveLength(201);
    expect(transport.stderrTail()).toBe(["line 196", "line 197", "line 198", "line 199", "partial"].join("\n"));
    expect(stripAnsi("\u001b[1;32mok\u001b[0m \u001b]0;title\u0007done")).toBe("ok done");
  });

  it("shuts down by closing stdin when the process cooperates, and is idempotent", async () => {
    const transport = nodeTransport("process.stdin.resume(); process.stdin.on('end', () => process.exit(0))");
    const first = transport.shutdown({ graceMs: 5_000 });
    const second = transport.shutdown();
    expect(second).toBe(first);
    const info = await first;
    expect(info).toEqual({ code: 0, signal: null });
    expect(await transport.shutdown()).toEqual(info);
    expect(transport.exit).toEqual(info);
  });

  posixOnly("escalates to SIGTERM, then SIGKILL", async () => {
    // Ignores the end of stdin and stays alive.
    const stubborn = nodeTransport(
      "process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 1000)",
    );
    const terminated = await stubborn.shutdown({ graceMs: 100, terminateMs: 2_000 });
    expect(terminated.signal).toBe("SIGTERM");

    // Also ignores SIGTERM. It says so once the handler is installed: a fixed delay was not enough on a busy
    // machine (Node had not started yet, so SIGTERM still killed it).
    const immortal = nodeTransport(
      "process.stdin.resume(); process.stdin.on('end', () => {}); process.on('SIGTERM', () => {}); " +
        "process.stdout.write(JSON.stringify({ type: 'armed' }) + '\\n'); setInterval(() => {}, 1000)",
    );
    const armed = new Promise<void>((resolve) => immortal.onItem(() => resolve()));
    await armed;
    const killed = await immortal.shutdown({ graceMs: 100, terminateMs: 200 });
    expect(killed.signal).toBe("SIGKILL");
  });

  it("reports a process that could not be started", async () => {
    const handle = spawnPiProcess("/nonexistent/pi-atelier-test/pi", ["--mode", "rpc"], {
      cwd: process.cwd(),
      env: process.env,
    });
    const transport = createTransport(handle);
    const { exit } = collect(transport);
    const info = await exit;
    expect(info.code).toBeNull();
    expect(info.signal).toBeNull();
    expect((info.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT");
    expect(transport.write("{}\n")).toBe(false);
    expect(transport.pid).toBeUndefined();
  });
});
