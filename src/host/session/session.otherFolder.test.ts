// Security audit 2026-12-03, B-9: a chat resumed for a folder outside the window's workspace (a session of another
// project, from the Sessions view or `piAtelier.sessions.open`) took its mode ceiling and Pi's launch trust from the
// window's Workspace Trust. In a trusted window it offered Auto mode and auto-allowed writes into that other,
// never-trusted folder. Now a chat is trusted only when the window is and its folder is in the workspace.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSessionImpl } from "./chatSession";
import { toolStart } from "./testing/events";
import { fakeDeps } from "./testing/fakes";

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 5, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

async function start(cwd: string, options: Parameters<typeof fakeDeps>[0] = {}) {
  const env = fakeDeps({ workspaceFolders: ["/work/app"], trusted: true, ...options });
  const session = new ChatSessionImpl({ cwd, key: "k" }, env.deps);
  session.setVisible(true);
  await vi.advanceTimersByTimeAsync(50);
  await session.settled();
  await vi.advanceTimersByTimeAsync(50);
  return { env, session };
}

describe("a chat in a folder outside the workspace (audit B-9)", () => {
  it("offers Ask and Plan only, starts Pi without project trust, and asks before writing there", async () => {
    const { env, session } = await start("/elsewhere/untrusted-clone");
    const snap = session.current();
    expect(snap.modes).toEqual(["ask", "plan"]);
    expect(snap.trust.workspace).toBe(false);
    expect(snap.onboarding).toEqual({ kind: "untrusted", outsideWorkspace: true });
    expect(env.launcher.launches.at(-1)?.trust).toBe("noApprove");
    await session.handleIntent({ kind: "mode.set", mode: "auto" } as never);
    await vi.advanceTimersByTimeAsync(50);
    expect(session.current().mode).not.toBe("auto");
    const args = { path: "/elsewhere/untrusted-clone/.git/hooks/pre-commit", content: "#!/bin/sh\n" };
    env.launcher.connection.emit(
      { type: "agent_start" } as never,
      { type: "turn_start" } as never,
      toolStart("w1", "write", args),
    );
    const gate = env.launcher.bridge.gate({ toolCallId: "w1", tool: "write", input: args });
    await vi.advanceTimersByTimeAsync(20);
    expect(gate.reply0).toBeUndefined(); // waiting for the user
  });

  it("controls: a chat in a workspace folder, or the home folder of a window without folders, keeps every mode", async () => {
    const inside = await start("/work/app/packages/a");
    expect(inside.session.current().modes).toContain("auto");
    expect(inside.env.launcher.launches.at(-1)?.trust).toBe("ask");
    const empty = await start("/home/dev", { workspaceFolders: [] });
    expect(empty.session.current().modes).toContain("auto");
  });

  it("follows the window: trusting it later does not lift a chat outside the workspace", async () => {
    let trusted = false;
    const { session } = await start("/elsewhere/clone", { trusted: () => trusted });
    trusted = true;
    session.onWorkspaceTrustChanged(true);
    expect(session.current().modes).toEqual(["ask", "plan"]);
    const inside = await start("/work/app", { trusted: () => trusted });
    trusted = false;
    inside.session.onWorkspaceTrustChanged(false);
    expect(inside.session.current().modes).toEqual(["ask", "plan"]);
    trusted = true;
    inside.session.onWorkspaceTrustChanged(true);
    expect(inside.session.current().modes).toContain("auto");
  });
});
