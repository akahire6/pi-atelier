// @vitest-environment happy-dom
import type { ConfigProposal } from "@shared/proposals";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fullSnapshot, SETTINGS_FIXTURES } from "./fixtures";
import { click, type RenderedSettings, renderSettings } from "./testing";

const views: RenderedSettings[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(...args: Parameters<typeof renderSettings>) {
  const view = renderSettings(...args);
  views.push(view);
  return view;
}

describe("shell", () => {
  it("shows a loading state until the first snapshot", () => {
    const view = mount(null);
    expect(view.text()).toContain("Loading settings");
    view.emit({ type: "snapshot", snapshot: fullSnapshot() });
    expect(view.container.querySelectorAll('[role="tab"]')).toHaveLength(5);
  });

  it("switches tabs and tells the host", () => {
    const view = mount(fullSnapshot());
    const tab = [...view.container.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Web search");
    click(tab);
    expect(view.client.store.getState().tab).toBe("web");
    expect(view.host.lastIntent("tab.select")?.payload).toEqual({ tab: "web" });
    expect(view.text()).toContain("Test search");
  });

  it("shows the tab the host reveals", () => {
    const view = mount(fullSnapshot());
    view.emit({ type: "reveal", tab: "permissions" });
    expect(view.text()).toContain("Default approval mode");
  });

  it("renders every fixture state without errors", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fixture of SETTINGS_FIXTURES) {
      const view = renderSettings(fixture.snapshot(), {
        tab: fixture.tab,
        ...(fixture.drafts ? { drafts: fixture.drafts } : {}),
      });
      expect(view.container.textContent?.length, fixture.id).toBeGreaterThan(10);
      view.unmount();
    }
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("unsaved changes", () => {
  const pending = (id: string, path = "/a/models.json"): ConfigProposal => ({
    id,
    target: { kind: "models.json", path, scope: "user", exists: true },
    kind: "remove-model",
    baseHash: "h",
    before: "",
    after: "",
    summary: [{ code: "model-removed", params: { modelKey: "gpu-box/gemma-3-27b" } }],
    affectsCli: true,
    followUp: [],
    createdAt: 0,
  });

  it("lists pending proposals with their summary, shows a diff and discards one", async () => {
    const snapshot = fullSnapshot();
    snapshot.proposals = [pending("p1")];
    const view = mount(snapshot);
    expect(view.text()).toContain("1 unsaved change");
    expect(view.text()).toContain("Remove model gpu-box/gemma-3-27b");
    click(view.button("Show diff"));
    expect(view.host.lastIntent("proposal.openDiff")?.payload).toEqual({ proposalId: "p1" });
    click(view.button("Discard this change"));
    expect(view.host.lastIntent("proposal.discard")?.payload).toEqual({ proposalId: "p1" });
  });

  it("turns drafts into proposals, then reviews each one through the host", async () => {
    const view = mount(fullSnapshot(), {
      drafts: { models: { "llamacpp-8080/qwen3-coder-30b": { maxTokens: "4096" } }, mcp: {} },
    });
    expect(view.text()).toContain("1 unsaved change");
    click(view.button("Review diff and save"));
    await view.settle();
    expect(view.host.lastIntent("models.proposeEdit")?.payload).toEqual({
      modelKey: "llamacpp-8080/qwen3-coder-30b",
      maxTokens: 4096,
    });
    const proposal = pending("p7");
    await view.reply("models.proposeEdit", { proposal });
    view.emit({ type: "patch", rev: 2, patch: { proposals: [proposal] } });
    await view.settle();
    expect(view.host.lastIntent("proposal.apply")?.payload).toEqual({ proposalId: "p7" });
    await view.reply("proposal.apply", { result: { ok: true, proposalId: "p7", newHash: "h2" } });
    view.emit({ type: "patch", rev: 3, patch: { proposals: [] } });
    await view.settle();
    expect(view.text()).toContain("Saved models.json.");
    expect(view.text()).not.toContain("unsaved change");
  });

  it("stops when the user declines, and says nothing", async () => {
    const snapshot = fullSnapshot();
    snapshot.proposals = [pending("p1"), pending("p2", "/a/settings.json")];
    const view = mount(snapshot);
    click(view.button("Review diff and save"));
    await view.settle();
    await view.reply("proposal.apply", { result: { ok: false, proposalId: "p1", reason: "declined" } });
    await view.settle();
    expect(view.host.intents().filter((i) => i.name === "proposal.apply")).toHaveLength(1);
    expect(view.text()).toContain("2 unsaved changes");
  });

  it("discards drafts and every pending proposal", async () => {
    const snapshot = fullSnapshot();
    snapshot.proposals = [pending("p1")];
    const view = mount(snapshot, { drafts: { models: {}, defaultModel: "gpu-box/gemma-3-27b", mcp: {} } });
    expect(view.text()).toContain("2 unsaved changes");
    click(view.button("Discard"));
    await view.settle();
    // The host asks first (a modal); the edits stay until it agreed.
    expect(view.host.lastIntent("proposal.discardAll")?.payload).toEqual({ drafts: 1 });
    expect(view.client.store.getState().drafts).toMatchObject({ defaultModel: "gpu-box/gemma-3-27b" });
    await view.reply("proposal.discardAll", {});
    expect(view.client.store.getState().drafts).toEqual({ models: {}, mcp: {} });
  });

  it("keeps everything when the host's confirmation is cancelled", async () => {
    const snapshot = fullSnapshot();
    snapshot.proposals = [pending("p1")];
    const view = mount(snapshot, { drafts: { models: {}, defaultModel: "gpu-box/gemma-3-27b", mcp: {} } });
    click(view.button("Discard"));
    await view.settle();
    await view.fail("proposal.discardAll", { code: "cancelled" });
    expect(view.client.store.getState().drafts).toMatchObject({ defaultModel: "gpu-box/gemma-3-27b" });
  });
});
