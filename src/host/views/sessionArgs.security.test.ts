// Security audit 2026-12-03, B-9: `piAtelier.sessions.*` accepted any object shaped like a Sessions-view node, so
// a caller (another extension, a `command:` link) could open a chat on any file and folder it chose. Only sessions
// the index lists are acted on.

import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./sessionSummary";
import { indexedSession } from "./sessionsView";

const listed: SessionSummary = {
  file: "/home/dev/.pi/agent/sessions/--work-app--/2026.jsonl",
  cwd: "/work/app",
} as SessionSummary;
const index = { find: (file: string) => (file === listed.file ? listed : undefined) };

describe("session command arguments (audit B-9)", () => {
  it("are looked up in the index; the argument's own file and folder are never used", () => {
    expect(
      indexedSession({ kind: "session", summary: { file: "/any/file.jsonl", cwd: "/any/cwd" } }, index),
    ).toBeUndefined();
    // A listed file with a forged folder gets the index's folder.
    expect(indexedSession({ kind: "session", summary: { file: listed.file, cwd: "/elsewhere" } }, index)).toBe(listed);
    expect(indexedSession({ kind: "project", cwd: "/x" }, index)).toBeUndefined();
    expect(indexedSession("str", index)).toBeUndefined();
  });
});
