// @vitest-environment happy-dom

import { PERMISSION_MODES } from "@shared/protocol/common";
import {
  assistantRow,
  getScenario,
  readySnapshot,
  runScenario,
  snapshotAt,
  textBlock,
  thinkingBlock,
  toolBlock,
  toolCall,
  userRow,
} from "@shared/protocol/fixtures";
import type { ChatSnapshot, NoticeRowVM } from "@shared/protocol/viewmodel";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { modeLabel } from "../approval/labels";
import { type Rendered, renderWithStore } from "../platform/testing";
import { modeName, noticeText } from "./labels";
import { MessageList } from "./MessageList";

let views: Rendered[] = [];
afterEach(() => {
  for (const view of views) view.unmount();
  views = [];
});

function mount(snapshot: ChatSnapshot, options: Parameters<typeof renderWithStore>[2] = {}): Rendered {
  const view = renderWithStore(snapshot, <MessageList />, options);
  views.push(view);
  return view;
}

function scenario(id: string, at?: number): ChatSnapshot {
  const found = getScenario(id);
  if (!found) throw new Error(`no scenario ${id}`);
  return at === undefined ? runScenario(found) : snapshotAt(found, at);
}

function button(view: Rendered, name: string): HTMLButtonElement {
  const found = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === name || b.textContent?.trim() === name,
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

function click(el: HTMLElement) {
  act(() => el.click());
}

function densitySnapshot(): ChatSnapshot {
  return readySnapshot("d", {
    rows: [
      {
        kind: "system",
        id: "sys",
        sections: [{ name: "tools", chars: 1200 }],
        toolsAdded: ["read"],
        toolsRemoved: [],
        estTokens: 300,
      },
      { kind: "custom", id: "x1", customType: "memory", text: "Remember: tabs, not spaces.", display: false },
      userRow("u1", "Fix it"),
      assistantRow("a1", [
        thinkingBlock("I should read the file first.", true, { ms: 1200, estTokens: 9 }),
        toolBlock(toolCall("t1", "read", "read", { title: "src/a.ts" })),
        toolBlock(toolCall("t2", "bash", "bash", { title: "npm test" })),
        toolBlock(toolCall("t3", "edit", "edit", { title: "src/a.ts" })),
        textBlock("Fixed."),
      ]),
    ],
  });
}

describe("density", () => {
  it("standard: one card per tool, hidden custom messages left out, thinking collapsed", () => {
    const view = mount(densitySnapshot());
    expect(view.container.querySelector('[data-row-id="x1"]')).toBeNull();
    expect(view.container.querySelector(".pia-toolgroup")).toBeNull();
    expect(view.container.textContent).toContain("Thought for");
    expect(view.container.textContent).not.toContain("I should read the file first.");
    expect(view.container.textContent).not.toContain("Remember: tabs");
  });

  it("focus folds the turn's tools into one line; verbose expands everything", () => {
    const view = mount(densitySnapshot());
    view.emit({ type: "config", config: { density: "focus" } });
    const group = view.container.querySelector(".pia-toolgroup");
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain("3 tool calls");
    // Text answers stay.
    expect(view.container.textContent).toContain("Fixed.");

    view.emit({ type: "config", config: { density: "verbose" } });
    expect(view.container.querySelector(".pia-toolgroup")).toBeNull();
    const custom = view.container.querySelector('[data-row-id="x1"]');
    expect(custom?.textContent).toContain("Not shown to the user, but sent to the model");
    expect(custom?.textContent).toContain("Remember: tabs, not spaces.");
    expect(view.container.textContent).toContain("I should read the file first.");
    expect(view.container.querySelector(".pia-system__sections")).not.toBeNull();
  });

  it("a manual toggle wins over the density", () => {
    const view = mount(densitySnapshot());
    const trigger = view.container.querySelector<HTMLElement>(".pia-thinking__trigger");
    if (trigger) click(trigger);
    expect(view.container.textContent).toContain("I should read the file first.");
    view.emit({ type: "config", config: { density: "focus" } });
    expect(view.container.textContent).toContain("I should read the file first.");
  });
});

describe("user row", () => {
  it("switches branches with the ‹2/3› pager", () => {
    const view = mount(scenario("tool-gallery"));
    expect(view.container.querySelector(".pia-pager")?.textContent).toContain("2/3");
    click(button(view, "Next branch"));
    expect(view.host.lastIntent("branch.switch")?.intent).toEqual({ kind: "branch.switch", rowId: "u1", index: 3 });
    click(button(view, "Previous branch"));
    expect(view.host.lastIntent("branch.switch")?.intent).toEqual({ kind: "branch.switch", rowId: "u1", index: 1 });
    expect(view.container.querySelector('[data-row-id="u1"]')?.textContent).toContain("gallery");
  });

  it("copies, forks and shows exactly what was sent", () => {
    const view = mount(scenario("stream-thinking-answer"));
    // The hover actions mount when the row is first hovered or focused.
    expect(view.container.querySelector('[data-row-id="u1"] [aria-label="Copy message"]')).toBeNull();
    act(() => view.container.querySelector<HTMLElement>('article[data-row-id="u1"]')?.focus());
    click(button(view, "Copy message"));
    expect(view.host.lastIntent("copy")?.intent).toEqual({ kind: "copy", text: "Explain what refreshToken() does." });
    click(button(view, "Fork from here"));
    expect(view.host.lastIntent("fork")?.intent).toEqual({ kind: "fork", rowId: "u1" });
    click(button(view, "Show what was sent to the model"));
    expect(view.container.querySelector(".pia-user__sent")?.textContent).toContain('<file path="src/auth.ts" />');
    // Attachment chips open their file (with the selection's lines).
    const chip = [...view.container.querySelectorAll<HTMLButtonElement>(".pia-chip")].find((c) =>
      c.textContent?.includes("L38-44"),
    );
    if (chip) click(chip);
    expect(view.host.lastIntent("open.file")?.intent).toEqual({
      kind: "open.file",
      path: "src/auth.ts",
      line: 38,
      endLine: 44,
    });
  });

  it("blocks rewind, fork, branch and label during a run, and says why", () => {
    const running = readySnapshot("s", {
      rows: [userRow("u1", "Fix it", { branch: { index: 2, count: 3 } }), assistantRow("a1", [textBlock("…", false)])],
      run: { phase: "generating", since: 0, startedAt: 0 },
    });
    const view = mount(running);
    act(() => view.container.querySelector<HTMLElement>('article[data-row-id="u1"]')?.focus());
    for (const label of ["Fork from here", "Rewind", "Set label", "Next branch"]) {
      const control = button(view, label);
      expect(control?.getAttribute("aria-disabled"), label).toBe("true");
      const description = document.getElementById(control?.getAttribute("aria-describedby") ?? "");
      expect(description?.textContent, label).toBe("Not possible while the agent is running.");
      click(control);
    }
    expect(view.host.intents().filter((i) => ["fork", "rewind", "branch.switch"].includes(i.kind))).toHaveLength(0);
    // No menu or popover opens.
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    // Copying still works.
    click(button(view, "Copy message"));
    expect(view.host.lastIntent("copy")).toBeDefined();
  });

  it("marks steered and follow-up messages", () => {
    const view = mount(scenario("queue-steer-followup"));
    expect(view.container.querySelector('[data-row-id="u2"]')?.textContent).toContain("Steered");
    expect(view.container.querySelector('[data-row-id="u3"]')?.textContent).toContain("Follow-up");
  });
});

describe("assistant row", () => {
  it("shows the raw provider error with a retry action", () => {
    const view = mount(scenario("error-retry"));
    const row = view.container.querySelector('[data-row-id="a3"]');
    expect(row?.textContent).toContain("connect ECONNREFUSED 127.0.0.1:8080");
    const retry = [...(row?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (b) => b.textContent === "Retry",
    );
    if (retry) click(retry);
    expect(view.host.lastIntent("send")?.intent).toMatchObject({ kind: "send", delivery: "auto" });
  });

  it("offers Continue after the output limit and says Stopped after an abort", () => {
    const view = mount(
      readySnapshot("s", {
        rows: [
          userRow("u1", "Write a lot"),
          assistantRow("a1", [textBlock("Part one")], { status: "length", usage: { input: 10, output: 8192 } }),
          userRow("u2", "Again"),
          assistantRow("a2", [textBlock("Part")], { status: "aborted" }),
        ],
      }),
    );
    click(button(view, "Continue"));
    expect(view.host.lastIntent("send")?.intent).toEqual({ kind: "send", text: "continue", delivery: "auto" });
    expect(view.container.querySelector('[data-row-id="a2"]')?.textContent).toContain("Stopped");
  });

  it("leaves out the token counts of a stopped answer the server never reported", () => {
    const view = mount(
      readySnapshot("s", {
        rows: [
          userRow("u1", "Count"),
          assistantRow("a1", [textBlock("1\n2\n3")], { status: "aborted", usage: { input: 0, output: 0 } }),
        ],
      }),
    );
    const row = view.container.querySelector('[data-row-id="a1"]');
    expect(row?.textContent).toContain("Stopped");
    expect(row?.textContent).not.toContain("0 in");
  });

  it("shows model, tokens and speed in the footer", () => {
    const view = mount(scenario("stream-thinking-answer"));
    const footer = view.container.querySelector('[data-row-id="a1"] .pia-assistant__facts');
    expect(footer?.textContent).toContain("Qwen3 Coder 30B (local)");
    expect(footer?.textContent).toContain("1.5K in · 172 out");
    expect(footer?.textContent).toContain("41 tok/s");
    expect(footer?.textContent).toContain("TTFT 2.1s");
  });

  it("renders Japanese emphasis next to CJK punctuation as bold", () => {
    const view = mount(scenario("japanese-cjk"));
    const strong = [...view.container.querySelectorAll('[data-row-id="a1"] strong')].map((s) => s.textContent);
    expect(strong).toContain("原因。");
    expect(strong).toContain("注意：");
    expect(strong).toContain("キャッシュに保存");
  });

  it("shows a thinking ticker while reasoning streams", () => {
    const view = mount(scenario("stream-thinking-answer", 2400));
    expect(view.container.querySelector(".pia-thinking__ticker")?.textContent?.length).toBeGreaterThan(5);
    expect(view.container.textContent).toContain("Thinking…");
  });
});

describe("other rows", () => {
  it("dims rows before the compaction and explains the divider", () => {
    const view = mount(scenario("compaction"));
    const dimmed = [...view.container.querySelectorAll("[data-out-of-context]")].map((el) =>
      el.getAttribute("data-row-id"),
    );
    expect(dimmed).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);
    const divider = view.container.querySelector('[data-row-id="c1"]');
    expect(divider?.textContent).toContain("Compacted 31.4K → 9.1K tok (context almost full)");
    expect(divider?.textContent).toContain("Messages above this line are no longer sent to the model.");
  });

  it("shows a running compaction", () => {
    const view = mount(scenario("compaction", 1000));
    expect(view.container.querySelector('[data-row-id="c1"]')?.textContent).toContain("Compacting the context…");
  });

  it("runs a ! command with its context badge and a stop button", () => {
    const view = mount(scenario("tool-gallery", 0));
    const row = view.container.querySelector('[data-row-id="b1"]');
    expect(row?.textContent).toContain("$ git status --short");
    expect(row?.textContent).toContain("Output not in context");
    click(button(view, "Stop"));
    expect(view.host.lastIntent("bash.abort")).toBeDefined();
  });

  it("localizes notices and keeps their raw text", () => {
    const view = mount(scenario("plan-card"));
    expect(view.container.querySelector('[data-row-id="n1"]')?.textContent).toContain("Approval mode changed to Ask");
    const notify = mount(scenario("ext-dialogs"));
    expect(notify.container.querySelector('[data-row-id="n1"]')?.textContent).toContain("Deployed v1.4.0 to staging");
  });

  it("names modes in notices exactly as the mode picker does", () => {
    for (const mode of PERMISSION_MODES) expect(modeName(mode)).toBe(modeLabel(mode));
    const notice = { kind: "notice", code: "modeChanged", params: { mode: "acceptEdits" } } as unknown as NoticeRowVM;
    expect(noticeText(notice)).toBe("Approval mode changed to Auto-edit");
    expect(modeName("custom")).toBe("custom");
  });

  it("shows the system prompt row with its size and loads the full text on demand", () => {
    const view = mount(scenario("tool-gallery"));
    const row = view.container.querySelector<HTMLElement>('[data-row-id="sys"]');
    expect(row?.textContent).toContain("System prompt and tools");
    const trigger = row?.querySelector<HTMLElement>(".pia-system__trigger");
    if (trigger) click(trigger);
    click(button(view, "Load the full text (3.8 kB)"));
    expect(view.host.lastIntent("body.get")?.intent).toEqual({ kind: "body.get", key: "body:system" });
  });

  it("renders every fixture scenario at every step without throwing", () => {
    for (const id of [
      "stream-thinking-answer",
      "tools-read-bash",
      "edit-approval",
      "multi-approval",
      "error-retry",
      "compaction",
      "long-session",
      "japanese-cjk",
      "tool-gallery",
      "plan-card",
      "queue-steer-followup",
      "process-crashed",
    ]) {
      const found = getScenario(id);
      if (!found) throw new Error(id);
      const view = mount(found.initial);
      let seq = found.initial.seq;
      for (const step of found.steps) {
        view.emit({
          type: "deltas",
          sessionKey: found.initial.sessionKey,
          from: seq,
          to: seq + 1,
          deltas: step.deltas,
        });
        seq += 1;
      }
      expect(view.platform.store.getState().status).toBe("live");
      expect(view.container.querySelectorAll("article").length).toBeGreaterThan(0);
    }
  });
});
