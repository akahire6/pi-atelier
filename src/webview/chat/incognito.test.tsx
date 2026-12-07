// @vitest-environment happy-dom
// Incognito chats in the webview (core.md §9.6): nothing is kept with VS Code's webview state, the header says the
// chat is incognito, the empty state explains it, and what needs a session file is not offered.

import { runScenario, SCENARIOS } from "@shared/protocol/fixtures";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestPlatform } from "../platform/testing";
import { App } from "./App";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.useRealTimers();
});

const scenario = SCENARIOS.find((s) => s.id === "incognito-chat");
if (!scenario) throw new Error("the incognito-chat scenario is missing");

function mount(snapshot: Parameters<typeof createTestPlatform>[0], incognito: boolean) {
  const { platform, host } = createTestPlatform(snapshot, { init: { location: "editor", incognito } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<App platform={platform} />));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
    platform.dispose();
  });
  return { platform, host, container };
}

describe("incognito chat: webview state", () => {
  it("never calls setState, and ignores a state VS Code might hand back", () => {
    vi.useFakeTimers();
    const { platform, host } = createTestPlatform(scenario.initial, {
      init: { location: "editor", incognito: true },
      persisted: { sessionKey: "an-earlier-chat", draft: { text: "old draft", selectionStart: 0, selectionEnd: 0 } },
    });
    const setState = vi.spyOn(host, "setState");
    // The persisted state was ignored: the ready message names no chat, and the draft is empty.
    expect(host.posted[0]).toEqual({ type: "ready", schema: expect.any(Number) });
    expect(platform.store.getState().local.draft.text).toBe("");
    platform.local.setDraft("my private question");
    vi.runAllTimers();
    platform.dispose();
    expect(setState).not.toHaveBeenCalled();
  });

  it("a normal chat still keeps its draft", () => {
    vi.useFakeTimers();
    const { platform, host } = createTestPlatform(scenario.initial, { init: { location: "editor" } });
    platform.local.setDraft("keep me");
    vi.runAllTimers();
    expect(JSON.stringify(host.getState())).toContain("keep me");
    platform.dispose();
  });
});

describe("incognito chat: what it shows", () => {
  it("shows the badge and the explanation, and hides the tree button", () => {
    const { container } = mount(scenario.initial, true);
    expect(container.querySelector(".pia-header__incognito")?.textContent).toContain("Incognito");
    expect(container.querySelector(".pia-empty__title")?.textContent).toBe("Incognito chat");
    expect(container.textContent).toContain("Nothing from this chat is saved on this device");
    expect(container.textContent).toContain("Your model server still receives the conversation");
    expect(container.querySelector('[aria-label="Show the session tree"]')).toBeNull();
  });

  it("shows both incognito notices in the final state", () => {
    const { container } = mount(runScenario(scenario), true);
    expect(container.textContent).toContain("A settings change needs Pi to restart");
    expect(container.textContent).toContain("Pi started again.");
  });

  it("a normal chat has no badge and the usual empty state", () => {
    const { container } = mount(scenario.initial, false);
    expect(container.querySelector(".pia-header__incognito")).toBeNull();
    expect(container.querySelector(".pia-empty__title")?.textContent).toBe("Start a conversation");
  });
});
