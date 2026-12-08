// @vitest-environment happy-dom
import type { ConfigProposal } from "@shared/proposals";
import { afterEach, describe, expect, it } from "vitest";
import { fullSnapshot, SETTINGS_FIXTURES } from "../fixtures";
import { choose, click, type RenderedSettings, renderSettings, submit, type } from "../testing";

const views: RenderedSettings[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(snapshot = fullSnapshot()) {
  const view = renderSettings(snapshot, { tab: "mcp" });
  views.push(view);
  return view;
}

function fixture(id: string) {
  const found = SETTINGS_FIXTURES.find((f) => f.id === id);
  if (!found) throw new Error(id);
  return found.snapshot() ?? fullSnapshot();
}

const proposal = (id: string): ConfigProposal => ({
  id,
  target: { kind: "mcp.json", path: "/agent/mcp.json", scope: "user", exists: true },
  kind: "add-mcp-server",
  baseHash: "h",
  before: "",
  after: "",
  summary: [{ code: "mcp-server-added", params: { server: "brave-search" } }],
  affectsCli: true,
  followUp: ["reload-session"],
  createdAt: 0,
});

const select = (view: RenderedSettings, label: string) =>
  view.container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);

describe("servers", () => {
  it("shows state, transport, tools and the context cost", () => {
    const view = mount();
    expect(view.text()).toContain("github");
    expect(view.text()).toContain("Connected");
    expect(view.text()).toContain("https://api.githubcopilot.com/mcp/");
    expect(view.text()).toContain("Tools: 4 · declared directly: 2 · about 1.5K tokens per request");
    expect(view.text()).toContain("Directly declared MCP tools add about 2.1K tokens to every request");
    expect(view.text()).toContain("Failed");
    expect(view.text()).toContain("Server exited: BRAVE_API_KEY is not set");
  });

  it("refreshes the status and signs in", () => {
    const view = mount();
    click(view.button("Check status"));
    expect(view.host.lastIntent("mcp.refresh")).toBeDefined();
    expect(() => view.button("Sign in")).toThrow();
    click(view.button("Sign out"));
    expect(view.host.lastIntent("mcp.logout")?.payload).toEqual({ name: "github" });
  });

  it("keeps exposure, per-tool and enable changes as drafts, then proposes them", async () => {
    const view = mount();
    choose(select(view, "Exposure of filesystem"), "deferred");
    const githubEnabled = view.container.querySelectorAll<HTMLInputElement>(
      ".pia-settings__item input[type=checkbox]",
    )[0];
    click(githubEnabled);
    click(view.button("Tools (4)"));
    choose(select(view, "Exposure of the tool list_pull_requests"), "direct");
    choose(select(view, "Exposure of the tool search_code"), "inherit");
    expect(view.text()).toContain("2 unsaved changes");
    click(view.button("Review diff and save"));
    await view.settle();
    const requests = view.host.intents().filter((i) => i.name === "mcp.proposeExposure");
    expect(requests[0]?.payload).toEqual({
      name: "github",
      scope: "global",
      enabled: false,
      toolExposure: { create_issue: "direct", list_pull_requests: "direct" },
    });
  });

  it("removes a server through the host's consent flow", async () => {
    const view = mount();
    click(view.button("Remove filesystem"));
    await view.settle();
    expect(view.host.lastIntent("mcp.proposeRemove")?.payload).toEqual({ name: "filesystem", scope: "global" });
    await view.reply("mcp.proposeRemove", { proposal: proposal("p1") });
    expect(view.host.lastIntent("proposal.apply")?.payload).toEqual({ proposalId: "p1" });
  });

  it("flags a user server that a package runner starts in the project folder, and offers the fix", async () => {
    const snapshot = fullSnapshot();
    const server = snapshot.mcp.servers.find((s) => s.name === "filesystem");
    if (!server) throw new Error("no filesystem server in the fixture");
    server.packageRunner = "fixable";
    const view = mount(snapshot);
    expect(view.text()).toContain(
      "filesystem starts a package by name in the folder of each chat's project, so a project's own copy of the package or its registry settings could run instead.",
    );
    click(view.button("Run it from the home folder"));
    await view.settle();
    expect(view.host.lastIntent("mcp.proposeHomeCwd")?.payload).toEqual({ name: "filesystem" });
    await view.reply("mcp.proposeHomeCwd", { proposal: proposal("p2") });
    expect(view.host.lastIntent("proposal.apply")?.payload).toEqual({ proposalId: "p2" });
  });

  it("only explains the risk when moving the server would change what its paths mean", () => {
    const snapshot = fullSnapshot();
    const server = snapshot.mcp.servers.find((s) => s.name === "filesystem");
    if (!server) throw new Error("no filesystem server in the fixture");
    server.packageRunner = "relative-paths";
    const view = mount(snapshot);
    expect(view.text()).toContain("give it an absolute folder (cwd), or move it to a project's .pi/mcp.json.");
    expect(() => view.button("Run it from the home folder")).toThrow();
  });

  it("stores a missing variable without showing it", async () => {
    const view = mount();
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Value of BRAVE_API_KEY"]');
    expect(field?.type).toBe("password");
    type(field, "BSA-secret");
    submit(field?.closest("form"));
    expect(view.host.lastIntent("mcp.setSecret")?.payload).toEqual({ variable: "BRAVE_API_KEY", value: "BSA-secret" });
    await view.reply("mcp.setSecret", {});
    expect(field?.value).toBe("");
  });

  it("is read-only when another extension replaced Pi's MCP", () => {
    const view = mount(fixture("settings/mcp-read-only"));
    expect(view.text()).toContain("Read-only: pi-mcp-adapter replaces Pi's built-in MCP support");
    expect(select(view, "Exposure of github")?.disabled).toBe(true);
    expect(view.button("Remove github").disabled).toBe(true);
    expect(view.button("Look for servers").disabled).toBe(true);
  });

  it("offers sign-in when a server needs it", () => {
    const view = mount(fixture("settings/mcp-refreshing"));
    expect(view.text()).toContain("Needs sign-in");
    click(view.button("Sign in"));
    expect(view.host.lastIntent("mcp.login")?.payload).toEqual({ name: "github" });
  });

  it("marks project servers that Pi ignores", () => {
    const view = mount(fixture("settings/mcp-untrusted-project"));
    expect(view.text()).toContain("Pi ignores this project's .pi/mcp.json");
    expect(view.text()).toContain("ignored: project not trusted");
    expect(view.text()).toContain("Project MCP configuration ignored: project is not trusted");
  });
});

describe("preset and import", () => {
  it("adds Brave Search with its key going to secret storage", async () => {
    const view = mount(fixture("settings/mcp-import"));
    const field = view.container.querySelector<HTMLInputElement>('input[aria-label="Brave Search API key"]');
    type(field, "BSA-123");
    submit(field?.closest("form"));
    await view.settle();
    expect(view.host.lastIntent("mcp.proposePreset")?.payload).toEqual({
      presetId: "brave-search",
      keys: { BRAVE_API_KEY: "BSA-123" },
    });
    await view.reply("mcp.proposePreset", { proposal: proposal("p9") });
    expect(view.host.lastIntent("proposal.apply")?.payload).toEqual({ proposalId: "p9" });
  });

  it("scans other apps and imports the chosen servers", async () => {
    const view = mount(fixture("settings/mcp-import"));
    click(view.button("Look for servers"));
    expect(view.host.lastIntent("mcp.scanImports")).toBeDefined();
    expect(view.text()).toContain("Claude Code");
    expect(view.text()).toContain(
      "Uses SSE, which Pi does not support. The server may also answer at https://mcp.linear.app/mcp.",
    );
    expect(view.text()).toContain("Set the environment variable PG_URL for Pi.");
    click(view.button("Review diff and import"));
    await view.settle();
    expect(view.host.lastIntent("mcp.proposeImport")?.payload).toEqual({
      candidateId: "c1",
      names: ["context7"],
      scope: "global",
    });
  });
});
