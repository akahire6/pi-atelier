// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { fullSnapshot, SETTINGS_FIXTURES } from "../fixtures";
import { click, type RenderedSettings, renderSettings } from "../testing";

const views: RenderedSettings[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(snapshot = fullSnapshot()) {
  const view = renderSettings(snapshot, { tab: "permissions" });
  views.push(view);
  return view;
}

describe("permissions", () => {
  it("sets the default mode", () => {
    const view = mount();
    expect(view.text()).toContain("Auto (Pi native)");
    click(view.container.querySelector('input[type=radio][value="acceptEdits"]'));
    expect(view.host.lastIntent("permissions.setDefaultMode")?.payload).toEqual({ mode: "acceptEdits" });
  });

  it("keeps each page's radio group apart when several share a document (the state gallery)", () => {
    const first = mount();
    const second = mount();
    const checked = (view: RenderedSettings) =>
      view.container.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value;
    expect(checked(first)).toBe("ask");
    expect(checked(second)).toBe("ask");
    const name = (view: RenderedSettings) => view.container.querySelector("input[type=radio]")?.getAttribute("name");
    expect(name(first)).not.toBe(name(second));
  });

  it("limits modes in Restricted Mode", () => {
    const snapshot = SETTINGS_FIXTURES.find((f) => f.id === "settings/permissions-untrusted")?.snapshot();
    const view = mount(snapshot ?? fullSnapshot());
    expect(view.container.querySelector<HTMLInputElement>('input[type=radio][value="auto"]')?.disabled).toBe(true);
    expect(view.container.querySelector<HTMLInputElement>('input[type=radio][value="plan"]')?.disabled).toBe(false);
    expect(view.text()).toContain("In Restricted Mode only Ask and Plan are available.");
    expect(view.text()).not.toContain("npm test *");
  });

  it("lists saved rules and removes one", () => {
    const view = mount();
    expect(view.text()).toContain("This workspace");
    expect(view.text()).toContain("All workspaces");
    expect(view.text()).toContain("pastebin.com");
    click(view.button("Remove the rule for web_fetch"));
    expect(view.host.lastIntent("permissions.removeRule")?.payload).toEqual({ id: "r4" });
  });

  it("shows the always-confirm paths and toggles notifications and checkpoints", () => {
    const view = mount();
    expect(view.text()).toContain("**/.env");
    const boxes = view.container.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    click(boxes[0]);
    expect(view.host.lastIntent("permissions.update")?.payload).toEqual({ notifyWhenHidden: false });
    click(boxes[1]);
    expect(view.host.lastIntent("advanced.update")?.payload).toEqual({ checkpointsEnabled: false });
  });
});
