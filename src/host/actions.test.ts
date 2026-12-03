import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { createHostActions, type HostActionsDeps, noticeMessage, PI_INSTALL_URL } from "./actions";
import type { HostNotice } from "./ports";
import { memoryLogger } from "./webview/testing";

function setup(overrides: Partial<HostActionsDeps> = {}) {
  let now = 1_000;
  const revealed: string[] = [];
  const saved: string[] = [];
  let changed = 0;
  const handle = createHostActions({
    extensionId: "pi-atelier.pi-atelier",
    logger: memoryLogger(),
    showLogs: () => {},
    piSettings: () => ({ path: "", extraArgs: [], env: {} }),
    locatePi: async () => undefined,
    revealChat: (key) => revealed.push(key),
    setPiPath: async (file) => {
      saved.push(file);
    },
    onPiPathChanged: () => {
      changed += 1;
    },
    now: () => now,
    ...overrides,
  });
  return {
    actions: handle.actions,
    revealed,
    saved,
    get changed() {
      return changed;
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("noticeMessage", () => {
  it("turns each notice into a sentence that names what waits, never the command (audit B-2)", () => {
    const cases: [HostNotice, string, string][] = [
      [{ kind: "approvalWaiting", tool: "bash" }, "info", "approval: bash"],
      [{ kind: "approvalWaiting", tool: "mcp__x__y" }, "info", "approval: mcp__x__y"],
      [{ kind: "dialogWaiting", title: "Deploy?" }, "info", "answer: Deploy?"],
      [{ kind: "processCrashed", detail: "exit:1" }, "error", "unexpectedly: exit:1"],
      [{ kind: "trustGranted" }, "info", "next time Pi starts"],
    ];
    for (const [notice, level, text] of cases) {
      const message = noticeMessage(notice);
      expect(message.level).toBe(level);
      expect(message.message).toContain(text);
    }
  });
});

describe("createHostActions", () => {
  it("shows a notice once, with a Show button that reveals its chat", async () => {
    const shown = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue("Show" as never);
    const t = setup();
    t.actions.notifyNotice({ kind: "trustGranted" }, "chat-a");
    t.actions.notifyNotice({ kind: "trustGranted" }, "chat-b");
    await settle();
    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown.mock.calls[0]?.[1]).toBe("Show");
    expect(t.revealed).toEqual(["chat-a"]);
    t.advance(5_000);
    t.actions.notifyNotice({ kind: "trustGranted" }, "chat-b");
    await settle();
    expect(shown).toHaveBeenCalledTimes(2);
  });

  it("uses an error notification for a crash and reveals nothing when dismissed", async () => {
    const error = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined as never);
    const t = setup();
    t.actions.notifyNotice({ kind: "processCrashed", detail: "signal:SIGKILL" }, "chat-a");
    await settle();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("signal:SIGKILL"), "Show");
    expect(t.revealed).toEqual([]);
  });

  it("saves a picked pi executable and invalidates the launcher; a cancelled pick changes nothing", async () => {
    const dialog = vi.spyOn(vscode.window, "showOpenDialog").mockResolvedValue(undefined as never);
    const t = setup();
    expect(await t.actions.pickPiPath()).toBe(false);
    expect(t.saved).toEqual([]);
    dialog.mockResolvedValue([{ fsPath: "/opt/pi/bin/pi" }] as never);
    expect(await t.actions.pickPiPath()).toBe(true);
    expect(t.saved).toEqual(["/opt/pi/bin/pi"]);
    expect(t.changed).toBe(1);
  });

  it("opens the install guide and the trust editor", async () => {
    const open = vi.spyOn(vscode.env, "openExternal");
    const command = vi.spyOn(vscode.commands, "executeCommand");
    const t = setup();
    await t.actions.openInstallGuide();
    expect(String(open.mock.calls[0]?.[0])).toBe(PI_INSTALL_URL);
    await t.actions.manageTrust();
    expect(command).toHaveBeenCalledWith("workbench.trust.manage");
  });

  it("focuses the Session tree view for /tree", async () => {
    const command = vi.spyOn(vscode.commands, "executeCommand");
    await setup().actions.focusSessionTree?.();
    expect(command).toHaveBeenCalledWith("piAtelier.tree.focus");
  });

  it("detects model servers only when the settings view can show them", async () => {
    expect(setup().actions.detectModelServers).toBeUndefined();
    const t = setup({ detectModelServers: async () => 3 });
    expect(await t.actions.detectModelServers?.()).toBe(3);
    // No diff editor under the test stub: nothing to refresh.
    expect(t.actions.refreshDiff?.({ path: "/a", before: "", after: "", title: "a", key: "k" })).toBe(false);
  });

  it("asks before a rewind undoes other chats' changes, naming them and their files", async () => {
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const t = setup({ sessionLabel: async (id) => (id === "s2" ? "Refactor auth" : undefined) });
    const ask = (answer: string | undefined) => {
      warn.mockResolvedValueOnce(answer as never);
      return t.actions.confirmRewindOtherChats?.({
        cwd: "/w",
        files: ["src/a.ts", "b.md"],
        sessionIds: ["s2", "0123456789abcdef"],
      });
    };
    expect(await ask("Only This Chat's Changes")).toBe("thisChat");
    const [message, options, ...buttons] = warn.mock.calls[0] ?? [];
    expect(message).toContain("2 other chats");
    expect(options).toMatchObject({ modal: true });
    const detail = (options as { detail: string }).detail;
    expect(detail).toContain("Refactor auth");
    expect(detail).toContain("Unnamed chat (01234567)");
    expect(detail).toContain("src/a.ts\nb.md");
    expect(buttons).toEqual(["Restore All", "Only This Chat's Changes"]);
    expect(await ask("Restore All")).toBe("all");
    expect(await ask(undefined)).toBe("cancel");
  });
});

describe("noticeMessage and links (audit B-2)", () => {
  it("breaks link syntax in what an extension or a process wrote", () => {
    const crash = noticeMessage({
      kind: "processCrashed",
      detail: "Error: [Open log](command:workbench.action.reloadWindow)",
    });
    const dialog = noticeMessage({
      kind: "dialogWaiting",
      title: "Pick one [here](command:workbench.action.openSettings)",
    });
    for (const { message } of [crash, dialog]) {
      expect(message).not.toContain("](");
      expect(message).toContain("command:");
    }
    expect(dialog.message).toContain("Pick one [here] (command:workbench.action.openSettings)");
  });
});
