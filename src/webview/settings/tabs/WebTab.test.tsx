// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { fullSnapshot, SETTINGS_FIXTURES } from "../fixtures";
import { choose, click, type RenderedSettings, renderSettings, submit, type } from "../testing";

const views: RenderedSettings[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(snapshot = fullSnapshot()) {
  const view = renderSettings(snapshot, { tab: "web" });
  views.push(view);
  return view;
}

function fixture(id: string) {
  return SETTINGS_FIXTURES.find((f) => f.id === id)?.snapshot() ?? fullSnapshot();
}

describe("web search", () => {
  it("shows key status per provider, never a key", () => {
    const view = mount();
    expect(view.text()).toContain("Key stored in secret storage");
    expect(view.text()).toContain("Key from the environment");
    expect(view.text()).toContain("No key");
    for (const input of view.container.querySelectorAll<HTMLInputElement>("input[aria-label$='API key']")) {
      expect(input.type).toBe("password");
      expect(input.value).toBe("");
    }
  });

  it("changes provider, Brave endpoint and enablement through VS Code settings", () => {
    const view = mount();
    click(view.container.querySelector('input[type=radio][value="tavily"]'));
    expect(view.host.lastIntent("web.update")?.payload).toEqual({ provider: "tavily" });
    choose(view.container.querySelector('select[aria-label="Brave endpoint"]'), "llm-context");
    expect(view.host.lastIntent("web.update")?.payload).toEqual({ braveMode: "llm-context" });
    click(view.container.querySelector("input[type=checkbox]"));
    expect(view.host.lastIntent("web.update")?.payload).toEqual({ enabled: false });
  });

  it("sets and removes keys", async () => {
    const view = mount();
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Tavily API key"]');
    type(field, "tvly-abc");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("web.setKey")?.payload).toEqual({ provider: "tavily", key: "tvly-abc" });
    await view.reply("web.setKey", {});
    expect(field?.value).toBe("");
    click(view.button("Remove key"));
    expect(view.host.lastIntent("web.clearKey")?.payload).toEqual({ provider: "brave" });
  });

  it("tests the search and shows the result", async () => {
    const view = mount();
    click(view.button("Test search"));
    expect(view.host.lastIntent("web.test")?.payload).toEqual({ provider: "brave" });
    const ok = mount(fixture("settings/web-test-ok"));
    expect(ok.text()).toContain("Brave answered in 0.4s with 5 results.");
    const failed = mount(fixture("settings/web-test-failed"));
    expect(failed.text()).toContain('SearXNG refused JSON output. Add "json" to search.formats in its settings.yml.');
  });

  it("warns about two search tools", () => {
    const view = mount(fixture("settings/web-duplicate"));
    expect(view.text()).toContain("Two search tools");
    expect(view.text()).toContain("Searching with Brave…");
  });

  it("edits the fetch policy and the allowed domains", () => {
    const view = mount();
    choose(view.container.querySelector('select[aria-label="Local and private addresses"]'), "ask");
    expect(view.host.lastIntent("web.update")?.payload).toEqual({ allowLocalFetch: "ask" });
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Domain to allow"]');
    type(field, "nodejs.org");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("web.update")?.payload).toEqual({
      allowedDomains: ["docs.python.org", "developer.mozilla.org", "nodejs.org"],
    });
    click(view.button("Remove docs.python.org"));
    expect(view.host.lastIntent("web.update")?.payload).toEqual({ allowedDomains: ["developer.mozilla.org"] });
  });

  it("saves the SearXNG URL", () => {
    const view = mount(fixture("settings/web-test-failed"));
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="SearXNG URL"]');
    type(field, "http://127.0.0.1:8080");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("web.update")?.payload).toEqual({ searxngUrl: "http://127.0.0.1:8080" });
  });
});
