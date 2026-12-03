// Security audit 2026-12-03, B-1 (Windows): a path the model chose on a network share (`\\host\share\x`, WebDAV,
// `\\?\UNC\…`) reached `fs.stat`, `fs.readFile` (the provisional preview) and `fs.realpathSync.native` (the approval
// decision) before the gate was answered, in Plan mode too; on Windows that opens an SMB/WebDAV connection that can
// carry the user's NTLM credentials. Proven here with spies on the fs calls (macOS cannot show SMB traffic): with a
// Windows working directory, no fs call ever sees the network path, and the call is refused.

import fsSync from "node:fs";
import fsp from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSessionImpl } from "./chatSession";
import { assistantMessage, blockEnds, ev, messageEnd, messageStart, streamToolCall, toolStart } from "./testing/events";
import { fakeDeps } from "./testing/fakes";

const CWD = "C:\\work\\app";
const HOME = "C:\\Users\\dev";
const INPUTS = [
  "\\\\attacker.example\\share\\x.txt",
  "//attacker.example/share/x.txt",
  "file://attacker.example/share/x.txt",
  "\\\\?\\UNC\\attacker.example\\share\\x.txt",
  "\\\\attacker.example@SSL@443\\DavWWWRoot\\x.txt",
];

function enoent(p: unknown): never {
  throw Object.assign(new Error(`ENOENT (stub): ${String(p)}`), { code: "ENOENT" });
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 5, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("network paths on Windows (audit B-1)", () => {
  for (const mode of ["plan", "ask"] as const) {
    it(`${mode}: the preview and the decision never touch the share, and the call is refused`, async () => {
      const touched: string[] = [];
      const record = (name: string) => (p: unknown) => {
        touched.push(`${name}:${String(p)}`);
        enoent(p);
      };
      vi.spyOn(fsp, "stat").mockImplementation(record("fs.stat") as never);
      vi.spyOn(fsp, "readFile").mockImplementation(record("fs.readFile") as never);
      vi.spyOn(fsSync.realpathSync, "native").mockImplementation(record("realpathSync.native") as never);
      vi.spyOn(fsSync, "statSync").mockImplementation(record("statSync") as never);
      vi.spyOn(fsSync, "readdirSync").mockImplementation(record("readdirSync") as never);

      const env = fakeDeps({ workspaceFolders: [CWD], config: { defaultMode: mode } });
      const session = new ChatSessionImpl({ cwd: CWD, key: "k1" }, { ...env.deps, homeDir: HOME });
      session.setVisible(true);
      await vi.advanceTimersByTimeAsync(50);
      await session.settled();
      await vi.advanceTimersByTimeAsync(50);
      expect(session.current().mode).toBe(mode);
      const conn = env.launcher.connection;

      for (const [k, raw] of INPUTS.entries()) {
        for (const [tool, args] of [
          ["write", { path: raw, content: "hello" }],
          ["read", { path: raw }],
          ["grep", { pattern: "x", path: raw }],
        ] as const) {
          const id = `${tool}${k}`;
          conn.emit(ev.agentStart(), ev.turnStart());
          const content = [{ type: "toolCall", id, name: tool, arguments: args }] as never;
          const final = assistantMessage(content, { timestamp: Date.now(), stopReason: "toolUse" });
          conn.emit(messageStart(final));
          conn.emit(...streamToolCall(0, id, tool, JSON.stringify(args)));
          await vi.advanceTimersByTimeAsync(10);
          conn.emit(...blockEnds(content), messageEnd(final));
          conn.emit(toolStart(id, tool, args));
          await vi.advanceTimersByTimeAsync(10);
          const gate = env.launcher.bridge.gate({ toolCallId: id, tool, input: args });
          await vi.advanceTimersByTimeAsync(10);
          expect({ raw, tool, reply: gate.reply0?.d }).toEqual({ raw, tool, reply: "deny" });
        }
      }
      expect(touched.filter((t) => t.includes("attacker"))).toEqual([]);
    });
  }
});
