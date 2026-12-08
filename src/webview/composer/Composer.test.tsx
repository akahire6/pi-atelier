// @vitest-environment happy-dom
import { approval, LOCAL_MODEL, readySnapshot } from "@shared/protocol/fixtures";
import type { UiConfig } from "@shared/protocol/messages";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RequestError } from "../platform";
import { type Rendered, renderWithStore, settle } from "../platform/testing";
import { Composer } from "./Composer";

const views: Rendered[] = [];

afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
  document.body.innerHTML = "";
});

function mount(
  overrides: Partial<ChatSnapshot> = {},
  options: { config?: Partial<UiConfig>; canSend?: boolean; draft?: string } = {},
) {
  const view = renderWithStore(
    readySnapshot("t", overrides),
    <Composer canSend={options.canSend ?? true} modePicker={null} />,
    {
      ...(options.config ? { config: options.config } : {}),
      ...(options.draft !== undefined
        ? {
            persisted: {
              draft: {
                text: options.draft,
                selectionStart: options.draft.length,
                selectionEnd: options.draft.length,
              },
            },
          }
        : {}),
    },
  );
  views.push(view);
  const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
  return { ...view, textarea };
}

const RUNNING: Partial<ChatSnapshot> = { run: { phase: "generating", since: 0, startedAt: 0 } };

const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;

/** Types `value` into the textarea the way the browser does: new value, caret, `input` event. */
function type(el: HTMLTextAreaElement, value: string, caret = value.length) {
  act(() => {
    valueSetter?.call(el, value);
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

interface KeyInit {
  key: string;
  keyCode?: number;
  isComposing?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  code?: string;
}

const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Escape: 27,
  ArrowDown: 40,
  ArrowUp: 38,
  Tab: 9,
  Backspace: 8,
};

/** Dispatches a keydown and returns whether the default was prevented. */
function press(el: Element, init: KeyInit): boolean {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  const keyCode = init.keyCode ?? KEY_CODES[init.key] ?? 0;
  Object.defineProperty(event, "keyCode", { value: keyCode });
  Object.defineProperty(event, "which", { value: keyCode });
  if (init.isComposing !== undefined) Object.defineProperty(event, "isComposing", { value: init.isComposing });
  act(() => {
    el.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

function composition(el: Element, type: "compositionstart" | "compositionend", data = "") {
  act(() => {
    el.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
  });
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function draftOf(view: Rendered): string {
  return view.platform.store.getState().local.draft.text;
}

function options(): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
}

describe("sending", () => {
  it("sends with auto when idle and clears the draft", () => {
    const view = mount();
    type(view.textarea, "fix the refresh");
    expect(press(view.textarea, { key: "Enter" })).toBe(true);
    expect(view.host.lastIntent("send")?.intent).toEqual({ kind: "send", text: "fix the refresh", delivery: "auto" });
    expect(draftOf(view)).toBe("");
  });

  it("steers with Enter and queues a follow-up with Alt+Enter while running", () => {
    const view = mount(RUNNING);
    type(view.textarea, "also the tests");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("send")?.intent.delivery).toBe("steer");
    type(view.textarea, "then the PR");
    press(view.textarea, { key: "Enter", altKey: true });
    expect(view.host.lastIntent("send")?.intent).toEqual({ kind: "send", text: "then the PR", delivery: "followUp" });
  });

  it("follows enterWhileStreaming = followUp", () => {
    const view = mount(RUNNING, { config: { enterWhileStreaming: "followUp" } });
    type(view.textarea, "later");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("send")?.intent.delivery).toBe("followUp");
    type(view.textarea, "now");
    press(view.textarea, { key: "Enter", altKey: true });
    expect(view.host.lastIntent("send")?.intent.delivery).toBe("steer");
  });

  it("keeps Shift+Enter as a newline", () => {
    const view = mount();
    type(view.textarea, "line one");
    expect(press(view.textarea, { key: "Enter", shiftKey: true })).toBe(false);
    expect(view.host.lastIntent("send")).toBeUndefined();
  });

  it("with sendKey = modEnter, Enter is a newline and Cmd+Enter sends", () => {
    const view = mount({}, { config: { sendKey: "modEnter" } });
    type(view.textarea, "hello");
    expect(press(view.textarea, { key: "Enter" })).toBe(false);
    expect(view.host.lastIntent("send")).toBeUndefined();
    press(view.textarea, { key: "Enter", metaKey: true });
    expect(view.host.lastIntent("send")?.intent).toMatchObject({ text: "hello", delivery: "auto" });
  });

  it("runs ! and !! as user shell commands", () => {
    const view = mount();
    type(view.textarea, "!ls -la");
    expect(view.container.querySelector('.pia-editor[data-mode="shell"]')).not.toBeNull();
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("bash")?.intent).toEqual({
      kind: "bash",
      command: "ls -la",
      excludeFromContext: false,
    });
    type(view.textarea, "!! git status");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("bash")?.intent).toEqual({
      kind: "bash",
      command: "git status",
      excludeFromContext: true,
    });
    expect(view.host.lastIntent("send")).toBeUndefined();
  });

  it("does not send while canSend is false, and keeps the text", () => {
    const view = mount({}, { canSend: false });
    type(view.textarea, "queued thought");
    press(view.textarea, { key: "Enter" });
    expect(view.host.intents().filter((i) => i.kind === "send")).toHaveLength(0);
    expect(draftOf(view)).toBe("queued thought");
  });

  it("puts the text back when the host rejects the message", async () => {
    const view = mount();
    type(view.textarea, "hello");
    press(view.textarea, { key: "Enter" });
    const reqId = view.host.lastIntent("send")?.reqId ?? "";
    await act(async () => {
      view.host.emit({ type: "reply", reqId, ok: false, error: { code: "notReady", message: "x" } });
    });
    await settle();
    expect(draftOf(view)).toBe("hello");
  });

  // Correctness review F9: a timeout does not mean the host refused; the message may be running.
  it("does not put the text back when the request only timed out", async () => {
    const view = mount();
    type(view.textarea, "hello");
    view.platform.request = (() =>
      Promise.reject(new RequestError("timeout", "no reply", "send"))) as typeof view.platform.request;
    press(view.textarea, { key: "Enter" });
    await settle();
    expect(draftOf(view)).toBe("");
  });

  it("sends with the send button", () => {
    const view = mount();
    type(view.textarea, "via button");
    const button = view.container.querySelector<HTMLButtonElement>(".pia-composer__send-button");
    expect(button?.disabled).toBe(false);
    act(() => button?.click());
    expect(view.host.lastIntent("send")?.intent.text).toBe("via button");
  });
});

describe("IME", () => {
  it("never sends on an Enter that belongs to the composition", async () => {
    const view = mount();
    type(view.textarea, "にほんご");
    composition(view.textarea, "compositionstart");
    // Chromium: the converting / confirming Enter arrives as keyCode 229 with isComposing.
    expect(press(view.textarea, { key: "Enter", keyCode: 229, isComposing: true })).toBe(false);
    expect(press(view.textarea, { key: "Process", keyCode: 229 })).toBe(false);
    // Even a plain Enter while the composition is open belongs to the IME.
    press(view.textarea, { key: "Enter" });
    composition(view.textarea, "compositionend", "日本語");
    // WebKit-style: the confirming Enter arrives right after compositionend, as a normal key: swallowed, no newline.
    expect(press(view.textarea, { key: "Enter" })).toBe(true);
    expect(view.host.intents().filter((i) => i.kind === "send")).toHaveLength(0);
    // A deliberate Enter afterwards sends.
    await wait(50);
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("send")?.intent.text).toBe("にほんご");
  });

  it("ignores keyCode 229 and isComposing even without composition events", () => {
    const view = mount(RUNNING);
    type(view.textarea, "変換中");
    press(view.textarea, { key: "Enter", keyCode: 229 });
    press(view.textarea, { key: "Enter", isComposing: true });
    press(view.textarea, { key: "Enter", altKey: true, keyCode: 229 });
    expect(view.host.intents().filter((i) => i.kind === "send")).toHaveLength(0);
    // Esc during composition cancels the conversion, never the run.
    type(view.textarea, "");
    press(view.textarea, { key: "Escape", keyCode: 229, isComposing: true });
    expect(view.host.lastIntent("abort")).toBeUndefined();
  });

  it("does not move or pick in a popup while composing", async () => {
    const view = mount();
    type(view.textarea, "/");
    const before = view.textarea.getAttribute("aria-activedescendant");
    composition(view.textarea, "compositionstart");
    press(view.textarea, { key: "ArrowDown", keyCode: 229, isComposing: true });
    press(view.textarea, { key: "Enter", keyCode: 229, isComposing: true });
    expect(view.textarea.getAttribute("aria-activedescendant")).toBe(before);
    expect(view.host.lastIntent("slash.run")).toBeUndefined();
    composition(view.textarea, "compositionend");
  });
});

describe("mention popup", () => {
  it("searches, navigates with the keyboard, and inserts the path plus a chip", async () => {
    const view = mount();
    type(view.textarea, "look at @au");
    await wait(120);
    expect(view.host.lastIntent("mention.search")?.intent).toMatchObject({ query: "au" });
    await view.reply("mention.search", {
      items: [
        { kind: "file", label: "auth.ts", detail: "src/auth.ts", path: "src/auth.ts" },
        { kind: "file", label: "auth.test.ts", detail: "src/auth.test.ts", path: "src/auth.test.ts" },
      ],
    });
    expect(options()).toHaveLength(2);
    expect(view.textarea.getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    press(view.textarea, { key: "ArrowDown" });
    expect(view.textarea.getAttribute("aria-activedescendant")).toBe(options()[1]?.id);
    expect(press(view.textarea, { key: "Enter" })).toBe(true);
    expect(draftOf(view)).toBe("look at @src/auth.test.ts ");
    expect(view.host.lastIntent("attach.add")?.intent).toEqual({
      kind: "attach.add",
      source: "file",
      path: "src/auth.test.ts",
    });
    expect(view.host.lastIntent("send")).toBeUndefined();
    expect(options()).toHaveLength(0);
    // The inserted reference is atomic: one Backspace after deleting the space removes it whole.
    press(view.textarea, { key: "Backspace" });
    type(view.textarea, "look at @src/auth.test.ts");
    expect(press(view.textarea, { key: "Backspace" })).toBe(true);
    expect(draftOf(view)).toBe("look at ");
  });

  it("is an editable combobox that says how many suggestions there are", async () => {
    const view = mount();
    expect(view.textarea.getAttribute("role")).toBe("combobox");
    expect(view.textarea.getAttribute("aria-expanded")).toBe("false");
    type(view.textarea, "look at @au");
    expect(view.textarea.getAttribute("aria-expanded")).toBe("true");
    await wait(120);
    await view.reply("mention.search", {
      items: [
        { kind: "file", label: "auth.ts", detail: "src/auth.ts", path: "src/auth.ts" },
        { kind: "file", label: "auth.test.ts", detail: "src/auth.test.ts", path: "src/auth.test.ts" },
      ],
    });
    await wait(80);
    expect(view.platform.announcer.store.getState().polite).toBe("2 suggestions");
    press(view.textarea, { key: "Escape" });
    expect(view.textarea.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not pick a previous query's item while the new search runs", async () => {
    const view = mount();
    type(view.textarea, "@au");
    await wait(120);
    await view.reply("mention.search", {
      items: [{ kind: "file", label: "auth.ts", detail: "src/auth.ts", path: "src/auth.ts" }],
    });
    // The user types on; the old list stays visible while the search for "@api" is in flight.
    type(view.textarea, "@api");
    expect(options()).toHaveLength(1);
    expect(press(view.textarea, { key: "Enter" })).toBe(true);
    press(view.textarea, { key: "Tab" });
    expect(draftOf(view)).toBe("@api");
    expect(view.host.lastIntent("attach.add")).toBeUndefined();
    expect(view.host.lastIntent("send")).toBeUndefined();
    await wait(120);
    await view.reply("mention.search", {
      items: [{ kind: "file", label: "api.ts", detail: "src/api.ts", path: "src/api.ts" }],
    });
    press(view.textarea, { key: "Enter" });
    expect(draftOf(view)).toBe("@src/api.ts ");
  });

  it("shows symbols with their own icon and inserts them as a file reference with the line range", async () => {
    const view = mount();
    type(view.textarea, "fix @refresh");
    await wait(120);
    await view.reply("mention.search", {
      items: [
        {
          kind: "symbol",
          label: "AuthService.refreshToken",
          detail: "src/auth.ts#L10-L24",
          path: "src/auth.ts#L10-L24",
        },
      ],
    });
    expect(options()).toHaveLength(1);
    expect(options()[0]?.querySelector(".codicon-symbol-misc")).not.toBeNull();
    expect(options()[0]?.textContent).toContain("AuthService.refreshToken");
    expect(options()[0]?.textContent).toContain("src/auth.ts#L10-L24");
    press(view.textarea, { key: "Enter" });
    expect(draftOf(view)).toBe("fix @src/auth.ts#L10-L24 ");
    expect(view.host.lastIntent("attach.add")?.intent).toEqual({
      kind: "attach.add",
      source: "file",
      path: "src/auth.ts#L10-L24",
    });
  });

  it("keeps the typed text and explains when the host cannot search yet", async () => {
    const view = mount();
    type(view.textarea, "@src/a");
    await wait(120);
    const reqId = view.host.lastIntent("mention.search")?.reqId ?? "";
    await act(async () => {
      view.host.emit({ type: "reply", reqId, ok: false, error: { code: "failed", message: "not available yet" } });
    });
    expect(document.body.querySelector(".pia-suggest")?.textContent).toContain("File search is not available");
    // No toast: the failure is shown inline.
    expect(view.platform.toasts.store.getState().toasts).toHaveLength(0);
    // Enter with no items sends the text as typed.
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("send")?.intent.text).toBe("@src/a");
  });

  it("closes with Esc without stopping the run", async () => {
    const view = mount(RUNNING);
    type(view.textarea, "@");
    await wait(120);
    await view.reply("mention.search", { items: [{ kind: "terminal", label: "Terminal", detail: "zsh" }] });
    expect(options()).toHaveLength(1);
    press(view.textarea, { key: "Escape" });
    expect(options()).toHaveLength(0);
    expect(view.host.lastIntent("abort")).toBeUndefined();
  });
});

describe("slash palette", () => {
  it("lists commands with source badges and runs a built-in with slash.run", () => {
    const view = mount();
    type(view.textarea, "/");
    const names = options().map((o) => o.querySelector(".pia-mono")?.textContent);
    expect(names).toEqual(["/new", "/compact", "/model", "/tree", "/review", "/share"]);
    expect(options()[4]?.textContent).toContain("Prompt");
    expect(options()[4]?.textContent).toContain("User");
    expect(options()[5]?.classList.contains("is-dimmed")).toBe(true);
    type(view.textarea, "/comp");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("slash.run")?.intent).toEqual({ kind: "slash.run", name: "compact" });
    expect(draftOf(view)).toBe("");
  });

  it("sends Pi's commands as text, completes with Tab, and passes arguments", () => {
    const view = mount();
    type(view.textarea, "/rev");
    press(view.textarea, { key: "Tab" });
    expect(draftOf(view)).toBe("/review ");
    type(view.textarea, "/review the auth module");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("send")?.intent).toEqual({
      kind: "send",
      text: "/review the auth module",
      delivery: "auto",
    });
    type(view.textarea, "/compact keep the test plan");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("slash.run")?.intent).toEqual({
      kind: "slash.run",
      name: "compact",
      args: "keep the test plan",
    });
  });

  it("offers Pi's terminal for commands that only work there", () => {
    const view = mount();
    type(view.textarea, "/sha");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("open.terminal")).toBeDefined();
    expect(view.host.lastIntent("send")).toBeUndefined();
    type(view.textarea, "/share now");
    press(view.textarea, { key: "Enter" });
    expect(view.host.lastIntent("send")).toBeUndefined();
    expect(view.platform.toasts.store.getState().toasts[0]?.title).toContain("/share");
  });
});

describe("Esc", () => {
  it("stops the run when the composer is empty", () => {
    const view = mount(RUNNING);
    expect(press(view.textarea, { key: "Escape" })).toBe(true);
    expect(view.host.lastIntent("abort")).toBeDefined();
  });

  it("does nothing with text in the composer, when idle, or while an approval is pending", () => {
    const withText = mount(RUNNING);
    type(withText.textarea, "half a thought");
    press(withText.textarea, { key: "Escape" });
    expect(withText.host.lastIntent("abort")).toBeUndefined();

    const idle = mount();
    press(idle.textarea, { key: "Escape" });
    expect(idle.host.lastIntent("abort")).toBeUndefined();

    const pending = mount({ ...RUNNING, approvals: [approval("ap1", "t1", "edit", "src/a.ts")] });
    expect(press(pending.textarea, { key: "Escape" })).toBe(false);
    expect(pending.host.lastIntent("abort")).toBeUndefined();
  });

  it("has a Stop button while running", () => {
    const view = mount(RUNNING);
    const stop = view.container.querySelector<HTMLButtonElement>(".pia-composer__stop");
    act(() => stop?.click());
    expect(view.host.lastIntent("abort")).toBeDefined();
  });
});

describe("host UI actions", () => {
  it("inserts text at the caret", () => {
    const view = mount();
    type(view.textarea, "fix  please", 4);
    view.emit({ type: "ui", action: { t: "insertText", text: "@src/auth.ts#L10-L24" } });
    expect(draftOf(view)).toBe("fix @src/auth.ts#L10-L24 please");
    expect(document.activeElement).toBe(view.textarea);
  });

  it("follows setDraft (the platform stashes the old text) and offers undo", () => {
    const view = mount({}, { draft: "mine" });
    view.emit({ type: "ui", action: { t: "setDraft", text: "from an extension" } });
    expect(view.textarea.value).toBe("from an extension");
    expect(document.activeElement).toBe(view.textarea);
    const toast = view.platform.toasts.store.getState().toasts[0];
    act(() => toast?.action?.run());
    expect(view.textarea.value).toBe("mine");
  });

  it("offers the replaced text in the composer until it is restored or discarded", () => {
    const view = mount({}, { draft: "a long message I was writing" });
    expect(view.container.querySelector(".pia-composer__stash")).toBeNull();
    view.emit({ type: "ui", action: { t: "setDraft", text: "queued text" } });
    const bar = () => view.container.querySelector(".pia-composer__stash");
    expect(bar()?.textContent).toContain("Replaced text kept (28 characters):");
    expect(bar()?.textContent).toContain("a long message I was writing");
    act(() => [...(bar()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Restore")?.click());
    expect(view.textarea.value).toBe("a long message I was writing");
    // The text it replaced is kept in turn, and can be discarded.
    expect(bar()?.textContent).toContain("queued text");
    act(() => bar()?.querySelector<HTMLButtonElement>('button[aria-label="Discard the replaced text"]')?.click());
    expect(bar()).toBeNull();
    expect(view.textarea.value).toBe("a long message I was writing");
  });
});

describe("queue strip", () => {
  const queue = {
    steering: [{ id: "q1", text: "Also update the tsts", images: [] }],
    followUp: [{ id: "q2", text: "Then write the PR description.", images: [] }],
  };

  it("edits and removes queued messages", () => {
    const view = mount({ ...RUNNING, queue });
    const items = view.container.querySelectorAll(".pia-queue__item");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Steer");
    expect(items[1]?.textContent).toContain("Follow-up");
    act(() => items[0]?.querySelector<HTMLButtonElement>('button[aria-label="Edit queued message"]')?.click());
    const field = view.container.querySelector<HTMLTextAreaElement>(".pia-queue__field");
    expect(field).not.toBeNull();
    if (!field) return;
    type(field, "Also update the tests");
    // Enter during composition does not save.
    press(field, { key: "Enter", keyCode: 229, isComposing: true });
    expect(view.host.lastIntent("queue.edit")).toBeUndefined();
    press(field, { key: "Enter" });
    expect(view.host.lastIntent("queue.edit")?.intent).toEqual({
      kind: "queue.edit",
      id: "q1",
      text: "Also update the tests",
    });
    act(() =>
      view.container
        .querySelectorAll(".pia-queue__item")[1]
        ?.querySelector<HTMLButtonElement>('button[aria-label="Remove queued message"]')
        ?.click(),
    );
    expect(view.host.lastIntent("queue.remove")?.intent).toEqual({ kind: "queue.remove", id: "q2" });
  });
});

describe("images", () => {
  function paste(el: HTMLTextAreaElement, file: File, text = "") {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        files: [file],
        types: ["Files"],
        getData: (kind: string) => (kind === "text/plain" ? text : ""),
      },
    });
    act(() => {
      el.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }

  const png = () => new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

  it("attaches a pasted image when the model reads images", async () => {
    const view = mount({ model: { ...LOCAL_MODEL, vision: true } });
    expect(paste(view.textarea, png())).toBe(true);
    await wait(20);
    expect(view.host.lastIntent("attach.addImage")?.intent).toEqual({
      kind: "attach.addImage",
      mime: "image/png",
      dataBase64: "iVBORw==",
      name: "shot.png",
    });
  });

  it("warns first when the model has no vision input", async () => {
    const view = mount({ model: { ...LOCAL_MODEL, vision: false } });
    paste(view.textarea, png());
    await wait(20);
    expect(view.host.lastIntent("attach.addImage")).toBeUndefined();
    const toast = view.platform.toasts.store.getState().toasts[0];
    expect(toast?.level).toBe("warning");
    act(() => toast?.action?.run());
    await wait(20);
    expect(view.host.lastIntent("attach.addImage")?.intent.mime).toBe("image/png");
  });

  it("lets text win when the clipboard has both", () => {
    const view = mount({ model: { ...LOCAL_MODEL, vision: true } });
    expect(paste(view.textarea, png(), "a table copied from a spreadsheet")).toBe(false);
  });
});

describe("tray", () => {
  it("shows on and suggested chips with accept and remove", () => {
    const view = mount({
      model: { ...LOCAL_MODEL, vision: false },
      tray: [
        {
          id: "c1",
          kind: "file",
          label: "session.ts",
          path: "src/session.ts",
          estTokens: 2100,
          state: "suggested",
          origin: "auto",
          inline: false,
        },
        {
          id: "c2",
          kind: "image",
          label: "shot.png",
          image: { id: "i1", mime: "image/png", bytes: 10 },
          state: "on",
          origin: "user",
          inline: true,
        },
      ],
    });
    const chips = view.container.querySelectorAll(".pia-chip");
    expect(chips).toHaveLength(2);
    // The tooltip's facts (tokens, suggested) are the control's description for screen readers too.
    const main = chips[0]?.querySelector(".pia-chip__main");
    const description = document.getElementById(main?.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toContain("≈2.1K tokens");
    expect(description?.textContent).toContain("Suggested: not sent unless you add it");
    expect(chips[0]?.classList.contains("is-suggested")).toBe(true);
    expect(chips[1]?.classList.contains("is-warning")).toBe(true);
    act(() => chips[0]?.querySelector<HTMLButtonElement>(".pia-chip__main")?.click());
    expect(view.host.lastIntent("attach.set")?.intent).toEqual({ kind: "attach.set", id: "c1", state: "on" });
    act(() => chips[1]?.querySelector<HTMLButtonElement>(".pia-chip__remove")?.click());
    expect(view.host.lastIntent("attach.remove")?.intent).toEqual({ kind: "attach.remove", id: "c2" });
  });
});
