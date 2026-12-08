// @vitest-environment happy-dom
import { readySnapshot, T0 } from "@shared/protocol/fixtures";
import type { ChatSnapshot, ExtDialogVM } from "@shared/protocol/viewmodel";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Rendered, renderWithStore } from "../platform/testing";
import { ApprovalDock } from "./ApprovalDock";
import { byText, click, composition, focus, KEYS, press, typeInto, wait } from "./testUtils";

const views: Rendered[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
  vi.useRealTimers();
});

let clock = T0;
function mount(snapshot: ChatSnapshot) {
  const view = renderWithStore(snapshot, <ApprovalDock />, { now: () => clock });
  views.push(view);
  return view;
}

const PLAN = "## Plan\n\n1. Await `refresh()`\n2. Cache the token\n";

describe("plan card", () => {
  it("shows the plan and executes in Ask or Auto-edit", () => {
    const view = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: PLAN } }));
    const body = view.container.querySelector(".pia-plan__body");
    // Rendered as Markdown (lane 5): a heading, a numbered list, inline code.
    expect(body?.querySelector("h2")?.textContent).toBe("Plan");
    expect([...(body?.querySelectorAll("ol > li") ?? [])].map((li) => li.textContent)).toEqual([
      "Await refresh()",
      "Cache the token",
    ]);
    expect(body?.querySelector("code")?.textContent).toBe("refresh()");
    click(byText(view.container, "button", "Execute (Ask)"));
    expect(view.host.lastIntent("plan.resolve")?.intent).toEqual({ kind: "plan.resolve", action: "execute" });
    // A second click while the host has not answered sends nothing more.
    click(byText(view.container, "button", "Execute (Auto-edit)"));
    expect(view.host.intents().filter((i) => i.kind === "plan.resolve")).toHaveLength(1);

    const other = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: PLAN } }));
    click(byText(other.container, "button", "Execute (Auto-edit)"));
    expect(other.host.lastIntent("plan.resolve")?.intent.action).toBe("executeAcceptEdits");
  });

  it("disables Auto-edit execution when the mode is not available (untrusted workspace)", () => {
    const view = mount(
      readySnapshot("t", {
        mode: "plan",
        modes: ["ask", "plan"],
        trust: { workspace: false, project: "none" },
        plan: { rowId: "a2", markdown: PLAN },
      }),
    );
    const button = byText<HTMLButtonElement>(view.container, "button", "Execute (Auto-edit)");
    expect(button?.disabled).toBe(true);
    expect(button?.title).toBe("Not available in an untrusted workspace");
  });

  it("keeps planning", () => {
    const view = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: PLAN } }));
    click(byText(view.container, "button", "Keep planning"));
    expect(view.host.lastIntent("plan.resolve")?.intent).toEqual({ kind: "plan.resolve", action: "keepPlanning" });
  });

  it("revises with feedback typed in the card, IME-safe", async () => {
    const view = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: PLAN } }));
    expect(view.container.querySelector(".pia-plan__title")?.textContent).toBe("Plan ready");
    // The reply field is always there; a plan without questions leaves focus where it was.
    const field = view.container.querySelector<HTMLTextAreaElement>(".pia-plan__reply textarea");
    if (!field) throw new Error("no field");
    expect(document.activeElement).not.toBe(field);
    expect(field.getAttribute("aria-label")).toBe("Revision request for the plan");
    focus(field);
    composition(field, "compositionstart");
    typeInto(field, "テストも追加して");
    press(field, { ...KEYS.enter, isComposing: true });
    composition(field, "compositionend");
    press(field, KEYS.enter);
    expect(view.host.lastIntent("plan.resolve")).toBeUndefined();
    await wait(40);
    press(field, KEYS.enter);
    expect(view.host.lastIntent("plan.resolve")?.intent).toEqual({
      kind: "plan.resolve",
      action: "revise",
      feedback: "テストも追加して",
    });
  });

  it("an empty reply sends nothing", () => {
    const view = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: PLAN } }));
    const field = view.container.querySelector<HTMLTextAreaElement>(".pia-plan__reply textarea");
    if (!field) throw new Error("no field");
    typeInto(field, "   ");
    press(field, KEYS.enter);
    expect(byText<HTMLButtonElement>(view.container, "button", "Send revision")?.disabled).toBe(true);
    expect(view.host.lastIntent("plan.resolve")).toBeUndefined();
  });

  it("an answer that asks the user is offered as questions to answer", () => {
    const asking =
      "## 前提として確認したいこと\n\n1. 1日で完結しますか、それとも空港泊も可ですか？\n2. 韓国と台湾、どちらに寄せますか\n\n" +
      "## 仮のプラン\n\n1. 成田→釜山\n2. 釜山→台北\n";
    const view = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: asking } }));
    const card = view.container.querySelector(".pia-plan");
    expect(card?.hasAttribute("data-asks")).toBe(true);
    expect(view.container.querySelector(".pia-plan__title")?.textContent).toBe("Pi is asking you");
    // The reply comes before the execute buttons, has the focus, and sending it is the main action.
    const field = view.container.querySelector<HTMLTextAreaElement>(".pia-plan__reply textarea");
    if (!field) throw new Error("no field");
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-label")).toBe("Your answer to Pi");
    const order = [...(card?.children ?? [])].map((el) => el.className);
    expect(order.indexOf("pia-plan__reply")).toBeLessThan(order.indexOf("pia-plan__actions"));
    expect(byText(view.container, "button", "Send answer")?.getAttribute("data-variant")).toBe("primary");
    expect(byText(view.container, "button", "Execute (Ask)")?.getAttribute("data-variant")).toBe("secondary");
    typeInto(field, "1日で完結、台湾寄りで");
    click(byText(view.container, "button", "Send answer"));
    expect(view.host.lastIntent("plan.resolve")?.intent).toEqual({
      kind: "plan.resolve",
      action: "revise",
      feedback: "1日で完結、台湾寄りで",
    });
  });

  it("does not take focus from a draft in progress", () => {
    const outside = document.createElement("textarea");
    outside.value = "half-typed";
    document.body.append(outside);
    try {
      outside.focus();
      const view = mount(readySnapshot("t", { mode: "plan", plan: { rowId: "a2", markdown: "Which file?" } }));
      expect(view.container.querySelector(".pia-plan__title")?.textContent).toBe("Pi is asking you");
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });
});

const SELECT: ExtDialogVM = {
  id: "d1",
  method: "select",
  title: "Which environment?",
  options: ["staging", "staging-eu", "production"],
  deadline: T0 + 6000,
  ts: T0,
};

describe("extension dialogs", () => {
  it("answers a select with a click or the number keys", () => {
    clock = T0;
    const view = mount(readySnapshot("t", { dialogs: [SELECT] }));
    const dialog = view.container.querySelector<HTMLElement>(".pia-dialog");
    expect(dialog?.textContent).toContain("Which environment?");
    const first = byText(dialog as HTMLElement, "button", "staging");
    focus(first);
    press(first as HTMLElement, KEYS.two);
    expect(view.host.lastIntent("dialog.value")?.intent).toEqual({
      kind: "dialog.value",
      id: "d1",
      value: "staging-eu",
    });

    const other = mount(readySnapshot("t", { dialogs: [SELECT] }));
    click(byText(other.container, "button", "production"));
    expect(other.host.lastIntent("dialog.value")?.intent.value).toBe("production");
  });

  it("does not let approval keys act on a dialog; Esc cancels it", () => {
    clock = T0;
    const view = mount(readySnapshot("t", { dialogs: [SELECT] }));
    const first = byText(view.container, "button", "staging") as HTMLElement;
    focus(first);
    press(first, KEYS.d);
    press(first, KEYS.j);
    expect(view.host.intents()).toHaveLength(0);
    expect(press(first, KEYS.escape).defaultPrevented).toBe(true);
    expect(view.host.intents()).toEqual([{ kind: "dialog.cancel", id: "d1" }]);
  });

  it("cancels from a text field with Esc, but not while an IME is composing", () => {
    clock = T0;
    const dialog: ExtDialogVM = { id: "d3", method: "input", title: "Release tag", ts: T0 };
    const view = mount(readySnapshot("t", { dialogs: [dialog] }));
    const field = view.container.querySelector<HTMLInputElement>(".pia-dialog input") as HTMLInputElement;
    focus(field);
    press(field, { ...KEYS.escape, isComposing: true });
    press(field, { ...KEYS.escape, keyCode: 229 });
    expect(view.host.intents()).toHaveLength(0);
    press(field, KEYS.escape);
    expect(view.host.lastIntent("dialog.cancel")?.intent).toEqual({ kind: "dialog.cancel", id: "d3" });
  });

  it("counts down on this page's clock, so a clock ahead of the host's does not expire a fresh dialog", () => {
    // Our clock is ten minutes ahead of the host's: the deadline (host clock) is long past on ours.
    clock = T0 + 600_000;
    const view = mount(readySnapshot("t", { dialogs: [SELECT] }));
    expect(view.container.textContent).toContain("Pi uses its default in 6 s");
    expect(byText<HTMLButtonElement>(view.container, "button", "staging")?.disabled).toBe(false);
    // Ten minutes behind: no ten-minute countdown either.
    clock = T0 - 600_000;
    const behind = mount(readySnapshot("t", { dialogs: [SELECT] }));
    expect(behind.container.textContent).toContain("Pi uses its default in 6 s");
  });

  it("announces a new dialog with its deadline", async () => {
    clock = T0;
    const view = mount(readySnapshot("t"));
    view.emit({
      type: "deltas",
      sessionKey: "t",
      from: 0,
      to: 1,
      deltas: [{ t: "set", key: "dialogs", value: [SELECT] }],
    });
    await wait(80);
    expect(view.platform.announcer.store.getState().assertive).toBe(
      "A Pi extension asks (without an answer, Pi uses its default in 6 s): Which environment?",
    );
  });

  it("counts down to the deadline and turns into 'expired' once it passes", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    clock = T0 + 1000;
    const view = mount(readySnapshot("t", { dialogs: [SELECT] }));
    expect(view.container.textContent).toContain("Pi uses its default in 5 s");
    clock = T0 + 6500;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.container.textContent).toContain("Expired: Pi applied its default.");
    expect(byText<HTMLButtonElement>(view.container, "button", "staging")?.disabled).toBe(true);
    press(byText(view.container, "button", "Dismiss") as HTMLElement, KEYS.one);
    expect(view.host.lastIntent("dialog.value")).toBeUndefined();
    click(byText(view.container, "button", "Dismiss"));
    expect(view.host.lastIntent("dialog.cancel")?.intent).toEqual({ kind: "dialog.cancel", id: "d1" });
  });

  it("shows a dialog the host marked expired as expired", () => {
    clock = T0;
    const view = mount(readySnapshot("t", { dialogs: [{ ...SELECT, expired: true }] }));
    expect(view.container.textContent).toContain("Expired: Pi applied its default.");
    expect(view.container.textContent).not.toContain("Pi uses its default in");
  });

  it("confirms with Yes / No", () => {
    clock = T0;
    const dialog: ExtDialogVM = { id: "d2", method: "confirm", title: "Run migrations?", message: "3 pending", ts: T0 };
    const view = mount(readySnapshot("t", { dialogs: [dialog] }));
    expect(view.container.textContent).toContain("3 pending");
    click(byText(view.container, "button", "No"));
    expect(view.host.lastIntent("dialog.confirm")?.intent).toEqual({
      kind: "dialog.confirm",
      id: "d2",
      confirmed: false,
    });
    const other = mount(readySnapshot("t", { dialogs: [dialog] }));
    click(byText(other.container, "button", "Yes"));
    expect(other.host.lastIntent("dialog.confirm")?.intent.confirmed).toBe(true);
  });

  it("submits an input with Enter, never during composition", async () => {
    clock = T0;
    const dialog: ExtDialogVM = { id: "d3", method: "input", title: "Release tag", placeholder: "v1.4.0", ts: T0 };
    const view = mount(readySnapshot("t", { dialogs: [dialog] }));
    const field = view.container.querySelector<HTMLInputElement>(".pia-dialog input");
    expect(field?.placeholder).toBe("v1.4.0");
    if (!field) throw new Error("no field");
    composition(field, "compositionstart");
    typeInto(field, "リリース");
    press(field, { ...KEYS.enter, keyCode: 229 });
    composition(field, "compositionend");
    expect(view.host.lastIntent("dialog.value")).toBeUndefined();
    await wait(40);
    press(field, KEYS.enter);
    expect(view.host.lastIntent("dialog.value")?.intent).toEqual({ kind: "dialog.value", id: "d3", value: "リリース" });
    const other = mount(readySnapshot("t", { dialogs: [dialog] }));
    click(byText(other.container, "button", "Cancel"));
    expect(other.host.lastIntent("dialog.cancel")?.intent).toEqual({ kind: "dialog.cancel", id: "d3" });
  });

  it("edits text with the prefill, submits with Cmd+Enter and offers 'Open in editor'", () => {
    clock = T0;
    const dialog: ExtDialogVM = { id: "d4", method: "editor", title: "Release notes", prefill: "## v1.4.0\n", ts: T0 };
    const view = mount(readySnapshot("t", { dialogs: [dialog] }));
    const field = view.container.querySelector<HTMLTextAreaElement>(".pia-dialog textarea");
    expect(field?.value).toBe("## v1.4.0\n");
    click(byText(view.container, "button", "Open in editor"));
    expect(view.host.lastIntent("dialog.openInEditor")?.intent).toEqual({ kind: "dialog.openInEditor", id: "d4" });
    if (!field) throw new Error("no field");
    press(field, KEYS.enter);
    expect(view.host.lastIntent("dialog.value")).toBeUndefined();
    press(field, KEYS.modEnter);
    expect(view.host.lastIntent("dialog.value")?.intent).toEqual({
      kind: "dialog.value",
      id: "d4",
      value: "## v1.4.0\n",
    });
  });

  it("takes focus for a new dialog when nothing else needs it", () => {
    clock = T0;
    const view = mount(readySnapshot("t"));
    view.emit({
      type: "deltas",
      sessionKey: "t",
      from: 0,
      to: 1,
      deltas: [{ t: "set", key: "dialogs", value: [SELECT] }],
    });
    expect(document.activeElement?.textContent).toContain("staging");
  });
});
