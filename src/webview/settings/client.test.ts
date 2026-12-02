import type { SettingsSnapshot } from "@shared/protocol/settings";
import { describe, expect, it } from "vitest";
import { createSettingsClient, isSettingsRequestError } from "./client";
import { draftCount, mcpDraftRequest, modelDraftChanges, parsePositiveInt } from "./drafts";
import { fullSnapshot } from "./fixtures";
import { MemorySettingsHost } from "./host";

function started() {
  const host = new MemorySettingsHost();
  const client = createSettingsClient({ host, autoDismiss: false, idPrefix: "t" });
  client.start();
  return { host, client };
}

describe("client", () => {
  it("posts ready, takes snapshots, applies patches in order and asks again after a gap", () => {
    const { host, client } = started();
    expect(host.posted).toEqual([{ type: "ready", schema: 1 }]);
    expect(client.store.getState().status).toBe("connecting");
    const snapshot = fullSnapshot();
    host.emit({ type: "snapshot", snapshot });
    expect(client.store.getState()).toMatchObject({ status: "live", snapshot });

    host.emit({ type: "patch", rev: 2, patch: { proposals: [] } });
    expect(client.store.getState().snapshot?.rev).toBe(2);
    // A stale duplicate is ignored; a gap asks for a full snapshot.
    host.emit({ type: "patch", rev: 2, patch: {} });
    expect(host.posted).toHaveLength(1);
    host.emit({ type: "patch", rev: 5, patch: {} });
    expect(host.posted.at(-1)).toEqual({ type: "ready", schema: 1 });
    expect(client.store.getState().snapshot?.rev).toBe(2);
  });

  it("correlates replies and turns failures into SettingsRequestError", async () => {
    const { host, client } = started();
    const ok = client.request("models.detect", {});
    const bad = client.request("proposal.apply", { proposalId: "p1" });
    const [first, second] = host.intents();
    expect(first).toEqual({ type: "intent", reqId: "t-1", name: "models.detect", payload: {} });
    host.emit({
      type: "reply",
      reqId: second?.reqId ?? "",
      name: "proposal.apply",
      ok: false,
      error: { code: "busy" },
    });
    host.emit({ type: "reply", reqId: first?.reqId ?? "", name: "models.detect", ok: true, data: { endpoints: [] } });
    await expect(ok).resolves.toEqual({ endpoints: [] });
    const error = await bad.catch((e: unknown) => e);
    expect(isSettingsRequestError(error) && error.code).toBe("busy");
  });

  it("rejects pending requests when disposed", async () => {
    const { client } = started();
    const pending = client.request("mcp.login", { name: "github" });
    client.dispose();
    const error = await pending.catch((e: unknown) => e);
    expect(isSettingsRequestError(error) && error.code).toBe("disposed");
  });

  it("reveals tabs, persists the tab and drafts, and restores them", () => {
    const { host, client } = started();
    host.emit({ type: "snapshot", snapshot: fullSnapshot() });
    host.emit({ type: "reveal", tab: "mcp" });
    expect(client.store.getState().tab).toBe("mcp");
    expect(host.lastIntent("tab.select")?.payload).toEqual({ tab: "mcp" });
    client.actions.setModelDraft("llamacpp-8080/qwen3-coder-30b", { maxTokens: "4096" });
    expect(host.getState()).toMatchObject({
      v: 1,
      tab: "mcp",
      drafts: { models: { "llamacpp-8080/qwen3-coder-30b": { maxTokens: "4096" } } },
    });

    const again = createSettingsClient({ host, autoDismiss: false });
    expect(again.store.getState().tab).toBe("mcp");
    expect(again.store.getState().drafts.models["llamacpp-8080/qwen3-coder-30b"]).toEqual({ maxTokens: "4096" });
  });

  it("drops drafts of models and servers that are gone", () => {
    const { host, client } = started();
    client.actions.setModelDraft("gone/model", { maxTokens: "1" });
    client.actions.setMcpDraft("global:gone", { enabled: false });
    client.actions.setDefaultDraft("gone/model");
    host.emit({ type: "snapshot", snapshot: fullSnapshot() });
    expect(client.store.getState().drafts).toEqual({ models: {}, mcp: {} });
  });

  it("keeps a few notices, newest last", () => {
    const { client } = started();
    for (const text of ["a", "b", "c", "d", "e"]) client.actions.notify("info", text);
    expect(client.store.getState().notices.map((n) => n.text)).toEqual(["b", "c", "d", "e"]);
    client.actions.dismiss(client.store.getState().notices[0]?.id ?? 0);
    expect(client.store.getState().notices).toHaveLength(3);
  });
});

describe("drafts", () => {
  const snapshot: SettingsSnapshot = fullSnapshot();
  const qwen = snapshot.models.configured[0];
  const github = snapshot.mcp.servers[0];

  it("parses typed numbers", () => {
    expect(parsePositiveInt("65,536")).toBe(65536);
    expect(parsePositiveInt(" 32768 ")).toBe(32768);
    expect(parsePositiveInt("0")).toBeUndefined();
    expect(parsePositiveInt("12k")).toBeUndefined();
  });

  it("finds what a model draft changes", () => {
    if (!qwen) throw new Error("fixture");
    expect(modelDraftChanges(qwen, { contextWindow: "32768", maxTokens: "4096", vision: true })).toEqual({
      changes: { maxTokens: 4096, vision: true },
      invalid: [],
    });
    expect(modelDraftChanges(qwen, { contextWindow: "" }).invalid).toEqual(["contextWindow"]);
    expect(modelDraftChanges(qwen, undefined)).toEqual({ changes: {}, invalid: [] });
  });

  it("builds the exposure request with the merged per-tool map", () => {
    if (!github) throw new Error("fixture");
    expect(mcpDraftRequest(github, { exposure: "hidden", enabled: true })).toBeUndefined();
    expect(mcpDraftRequest(github, { toolExposure: { search_code: null, list_pull_requests: "direct" } })).toEqual({
      name: "github",
      scope: "global",
      toolExposure: { create_issue: "direct", list_pull_requests: "direct" },
    });
    expect(mcpDraftRequest(github, { enabled: false })).toEqual({ name: "github", scope: "global", enabled: false });
  });

  it("counts unsaved edits", () => {
    expect(
      draftCount(
        {
          models: { "llamacpp-8080/qwen3-coder-30b": { maxTokens: "4096" }, "gpu-box/gemma-3-27b": { vision: true } },
          defaultModel: "gpu-box/gemma-3-27b",
          mcp: { "global:github": { exposure: "direct" }, "global:filesystem": { exposure: "direct" } },
        },
        snapshot,
      ),
    ).toBe(3);
  });
});
