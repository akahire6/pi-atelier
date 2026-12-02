// @vitest-environment happy-dom
import type { ConfigProposal } from "@shared/proposals";
import { afterEach, describe, expect, it } from "vitest";
import { fullSnapshot, SETTINGS_FIXTURES } from "../fixtures";
import { click, type RenderedSettings, renderSettings, submit, type } from "../testing";

const views: RenderedSettings[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(...args: Parameters<typeof renderSettings>) {
  const view = renderSettings(args[0], { tab: "models", ...args[1] });
  views.push(view);
  return view;
}

const proposal = (id: string): ConfigProposal => ({
  id,
  target: { kind: "models.json", path: "/agent/models.json", scope: "user", exists: true },
  kind: "add-models",
  baseHash: null,
  before: "",
  after: "",
  summary: [{ code: "model-added", params: { modelKey: "llamacpp-8080/qwen3-coder-30b" } }],
  affectsCli: true,
  followUp: [],
  createdAt: 0,
});

function fixture(id: string) {
  const found = SETTINGS_FIXTURES.find((f) => f.id === id);
  if (!found) throw new Error(id);
  return found;
}

const input = (view: RenderedSettings, label: string) =>
  view.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

describe("detected servers", () => {
  it("lists servers with their state and scans again on request", () => {
    const view = mount(fullSnapshot());
    expect(view.text()).toContain("llama.cpp");
    expect(view.text()).toContain("http://127.0.0.1:8080");
    expect(view.text()).toContain("2 models");
    expect(view.text()).toContain("Needs an API key");
    expect(view.text()).toContain("Not running");
    expect(view.text()).toContain("Already in models.json as llamacpp-8080");
    click(view.button("Scan again"));
    expect(view.host.lastIntent("models.detect")).toBeDefined();
  });

  it("stores a key for a key-protected endpoint and forgets what was typed", async () => {
    const view = mount(fullSnapshot());
    const field = input(view, "API key for http://127.0.0.1:8002");
    type(field, "sk-local-123");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("models.setEndpointKey")?.payload).toEqual({
      origin: "http://127.0.0.1:8002",
      key: "sk-local-123",
    });
    const endpoint = { ...fullSnapshot().models.endpoints[1], hasKey: true, status: "ok" as const };
    await view.reply("models.setEndpointKey", { endpoint: endpoint as never });
    expect(field?.value).toBe("");
    expect(view.container.innerHTML).not.toContain("sk-local-123");
  });

  it("adds an endpoint", async () => {
    const view = mount(fullSnapshot());
    const field = input(view, "Endpoint URL");
    type(field, "127.0.0.1:9931");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("models.addEndpoint")?.payload).toEqual({ url: "127.0.0.1:9931" });
  });

  it("adds models: context length asked where unknown, then straight to the host's diff", async () => {
    const view = mount(fullSnapshot());
    click(view.button("Add…"));
    const gemma = view.container.querySelectorAll<HTMLInputElement>(".pia-settings__pick input[type=checkbox]")[1];
    click(gemma);
    type(input(view, "Context length for gemma-3-27b"), "65536");
    click(view.button("Review diff and save"));
    await view.settle();
    expect(view.host.lastIntent("models.proposeAdd")?.payload).toEqual({
      origin: "http://127.0.0.1:8080",
      modelIds: ["qwen3-coder-30b", "gemma-3-27b"],
      contextWindows: { "gemma-3-27b": 65536 },
    });
    await view.reply("models.proposeAdd", { proposal: proposal("p1"), missingContextWindow: [] });
    expect(view.host.lastIntent("proposal.apply")?.payload).toEqual({ proposalId: "p1" });
  });

  it("asks again when the host still misses a context length", async () => {
    const view = mount(fullSnapshot());
    click(view.button("Add…"));
    click(view.button("Review diff and save"));
    await view.settle();
    await view.reply("models.proposeAdd", { missingContextWindow: ["qwen3-coder-30b"] });
    expect(view.text()).toContain("Enter the context length for: qwen3-coder-30b");
    expect(view.host.lastIntent("proposal.apply")).toBeUndefined();
  });
});

describe("configured models", () => {
  it("shows the table with the default model", () => {
    const view = mount(fullSnapshot());
    expect(input(view, "Context window of llamacpp-8080/qwen3-coder-30b")?.value).toBe("32768");
    expect(input(view, "Default model: llamacpp-8080/qwen3-coder-30b")?.checked).toBe(true);
    expect(input(view, "Image input for gpu-box/gemma-3-27b")?.checked).toBe(true);
    expect(view.text()).toContain("Reachable");
  });

  it("keeps edits as drafts until saved", () => {
    const view = mount(fullSnapshot());
    type(input(view, "Max output tokens of llamacpp-8080/qwen3-coder-30b"), "4096");
    click(input(view, "Default model: gpu-box/gemma-3-27b"));
    expect(view.text()).toContain("2 unsaved changes");
    expect(view.text()).toContain("Edited");
    expect(view.host.lastIntent("models.proposeEdit")).toBeUndefined();
    click(view.button("Undo the edits of llamacpp-8080/qwen3-coder-30b"));
    expect(view.text()).toContain("1 unsaved change");
  });

  it("checks health, removes through the host's consent flow", async () => {
    const view = mount(fullSnapshot());
    const testButtons = [...view.container.querySelectorAll("button")].filter((b) => b.textContent === "Test");
    click(testButtons[1]);
    expect(view.host.lastIntent("models.checkHealth")?.payload).toEqual({ modelKey: "gpu-box/gemma-3-27b" });
    click(view.button("Remove gpu-box/gemma-3-27b"));
    await view.settle();
    expect(view.host.lastIntent("models.proposeRemove")?.payload).toEqual({ modelKey: "gpu-box/gemma-3-27b" });
    await view.reply("models.proposeRemove", { proposal: proposal("p2") });
    expect(view.host.lastIntent("proposal.apply")?.payload).toEqual({ proposalId: "p2" });
  });

  it("offers drift fixes, deep-check suggestions and tuning", async () => {
    const view = mount(fixture("settings/models-checks").snapshot());
    expect(view.text()).toContain("The server runs a 65536-token context, but models.json declares 131072.");
    click(view.button("Use 65,536"));
    expect(view.client.store.getState().drafts.models["gpu-box/gemma-3-27b"]).toEqual({ contextWindow: "65536" });
    expect(view.text()).toContain("Thinking arrives inside the answer text.");
    expect(view.text()).toContain("Sending two short requests to the model…");
    click(view.button("Review suggested changes"));
    await view.settle();
    expect(view.host.lastIntent("models.proposeCompat")?.payload).toEqual({
      modelKey: "llamacpp-8080/qwen3-coder-30b",
      fields: ["supportsUsageInStreaming", "thinkingFormat"],
    });
    click(view.button("Review change"));
    await view.settle();
    expect(view.host.lastIntent("models.proposeTuning")?.payload).toEqual({
      modelKey: "llamacpp-8080/qwen3-coder-30b",
      scope: "pi-settings",
    });
  });

  it("does not edit a models.json that does not parse", () => {
    const view = mount(fixture("settings/models-parse-error").snapshot());
    expect(view.text()).toContain("models.json could not be read");
    expect(view.text()).toContain("Unexpected token");
  });

  it("opens models.json", () => {
    const view = mount(fullSnapshot());
    click(view.button("Open models.json"));
    expect(view.host.lastIntent("file.open")?.payload).toEqual({ kind: "models.json" });
  });

  it("explains failures with localized text", async () => {
    const view = mount(fullSnapshot());
    click(view.button("Scan again"));
    await view.fail("models.detect", { code: "timeout" });
    expect(view.text()).toContain("The extension did not answer in time.");
  });
});
