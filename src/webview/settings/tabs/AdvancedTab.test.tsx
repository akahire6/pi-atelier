// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { fullSnapshot, SETTINGS_FIXTURES } from "../fixtures";
import { click, type RenderedSettings, renderSettings, submit, type } from "../testing";

const views: RenderedSettings[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(snapshot = fullSnapshot()) {
  const view = renderSettings(snapshot, { tab: "advanced" });
  views.push(view);
  return view;
}

describe("advanced", () => {
  it("shows Pi and opens machine-scoped settings in VS Code", () => {
    const view = mount();
    expect(view.text()).toContain("/opt/homebrew/bin/pi");
    expect(view.text()).toContain("1.0.2");
    click(view.button("Set the path in Settings"));
    expect(view.host.lastIntent("settings.openVsCode")?.payload).toEqual({ key: "piAtelier.pi.path" });
    const edits = [...view.container.querySelectorAll("button")].filter((b) => b.textContent === "Edit");
    click(edits[1]);
    expect(view.host.lastIntent("settings.openVsCode")?.payload).toEqual({ key: "piAtelier.pi.env" });
  });

  it("shows only the names of environment variables", () => {
    const view = mount();
    expect(view.text()).toContain("HTTPS_PROXY, LOCAL_LLM_API_KEY");
  });

  it("says when Pi is missing", () => {
    const snapshot = SETTINGS_FIXTURES.find((f) => f.id === "settings/advanced-pi-missing")?.snapshot();
    const view = mount(snapshot ?? fullSnapshot());
    expect(view.text()).toContain("Pi was not found");
    expect(view.text()).toContain("--offline");
  });

  it("changes the guard", () => {
    const view = mount();
    click(view.container.querySelector("input[type=checkbox]"));
    expect(view.host.lastIntent("advanced.update")?.payload).toEqual({ guardEnabled: false });
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Limit in tokens"]');
    type(field, "3000");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("advanced.update")?.payload).toEqual({ guardCapTokens: 3000 });
    type(field, "");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("advanced.update")?.payload).toEqual({ guardCapTokens: null });
  });

  it("shows logs, opens files and deletes checkpoints", async () => {
    const view = mount();
    click(view.button("Show logs"));
    expect(view.host.lastIntent("logs.show")).toBeDefined();
    click(view.button("Open Pi's settings.json"));
    expect(view.host.lastIntent("file.open")?.payload).toEqual({ kind: "settings.json" });
    click(view.button("Delete checkpoints"));
    await view.reply("advanced.clearCheckpoints", { bytesFreed: 12_400_000 });
    expect(view.text()).toContain("Freed");
  });
});
