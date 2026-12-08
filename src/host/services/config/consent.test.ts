import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigFileKind, ProposalSummaryItem } from "@shared/proposals";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as vscode from "vscode";
import type { Logger } from "../../ports";
import { applyProposal } from "./apply";
import { describeSummaryItem, PROPOSAL_SCHEME, ProposalConsent } from "./consent";
import { buildProposal } from "./jsoncEdit";

// The real writer, watched: the tests check what the adapter asks of it as well as what lands on disk.
vi.mock("./apply", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./apply")>();
  return { ...actual, applyProposal: vi.fn(actual.applyProposal) };
});

type Provider = { provideTextDocumentContent(uri: { path: string }): string };

let root: string;
let backupDir: string;
let lines: string[];
let provider: Provider | undefined;
let unregistered: ReturnType<typeof vi.fn<() => void>>;
let consent: ProposalConsent;

const logger: Logger = {
  debug: () => {},
  info: (message) => lines.push(`info ${message}`),
  warn: (message) => lines.push(`warn ${message}`),
  error: (message) => lines.push(`error ${message}`),
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-consent-")));
  backupDir = path.join(root, "storage", "config-backups");
  lines = [];
  provider = undefined;
  unregistered = vi.fn<() => void>();
  vi.spyOn(vscode.workspace, "registerTextDocumentContentProvider").mockImplementation((scheme, value) => {
    expect(scheme).toBe(PROPOSAL_SCHEME);
    provider = value as Provider;
    return new vscode.Disposable(unregistered);
  });
  vi.mocked(applyProposal).mockClear();
  consent = new ProposalConsent({ logger, backupDir });
});

afterEach(() => {
  consent.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A proposal for `<root>/<name>`; the file is written with `before` unless `exists` is false. */
function proposal(
  options: { name?: string; kind?: ConfigFileKind; before?: string; after?: string; exists?: boolean } = {},
) {
  const file = path.join(root, options.name ?? "models.json");
  const exists = options.exists ?? true;
  const before = exists ? (options.before ?? "{}\n") : "";
  if (exists) fs.writeFileSync(file, before);
  const summary: ProposalSummaryItem[] = [
    { code: "provider-added", params: { providerId: "local", baseUrl: "http://10.0.0.7:8080/v1", apiKey: "sk-x" } },
  ];
  return buildProposal({
    target: { kind: options.kind ?? "models.json", path: file, scope: "user", exists },
    kind: "add-provider",
    before,
    after: options.after ?? '{ "providers": { "local": {} } }\n',
    summary,
    id: "p1",
  });
}

describe("describeSummaryItem", () => {
  it("describes every change with its ids and names", () => {
    const cases: [ProposalSummaryItem, string][] = [
      [{ code: "provider-added", params: { providerId: "local" } }, "Add provider local"],
      [{ code: "provider-updated", params: { providerId: "local" } }, "Change provider local"],
      [{ code: "provider-removed", params: { providerId: "local" } }, "Remove provider local"],
      [{ code: "model-added", params: { modelKey: "local/qwen" } }, "Add model local/qwen"],
      [{ code: "model-updated", params: { modelKey: "local/qwen" } }, "Change model local/qwen"],
      [{ code: "model-removed", params: { modelKey: "local/qwen" } }, "Remove model local/qwen"],
      [{ code: "default-model-set", params: { modelKey: "local/qwen" } }, "Make local/qwen the default model"],
      [{ code: "compaction-override-set", params: { modelKey: "local/qwen" } }, "Set compaction for local/qwen"],
      [
        { code: "compaction-override-removed", params: { modelKey: "local/qwen" } },
        "Remove the compaction setting for local/qwen",
      ],
      [{ code: "mcp-server-added", params: { server: "notes" } }, "Add MCP server notes"],
      [{ code: "mcp-server-updated", params: { server: "notes" } }, "Change MCP server notes"],
      [{ code: "mcp-server-removed", params: { server: "notes" } }, "Remove MCP server notes"],
      [{ code: "mcp-exposure-set", params: { server: "notes" } }, "Change how MCP server notes exposes its tools"],
      [{ code: "mcp-enabled-set", params: { server: "notes" } }, "Enable or disable MCP server notes"],
      [{ code: "file-created", params: { path: "/a/mcp.json" } }, "Create /a/mcp.json"],
    ];
    for (const [item, text] of cases) expect(describeSummaryItem(item), item.code).toBe(text);
    // An MCP line names the server by `name` when `server` is missing; a missing parameter is left empty.
    expect(describeSummaryItem({ code: "mcp-server-added", params: { name: "docs" } })).toBe("Add MCP server docs");
    expect(describeSummaryItem({ code: "provider-added" })).toBe("Add provider ");
  });
});

describe("ProposalConsent", () => {
  it("shows nothing and writes nothing when the proposal changes nothing", async () => {
    const run = vi.spyOn(vscode.commands, "executeCommand");
    const ask = vi.spyOn(vscode.window, "showWarningMessage");
    const same = proposal({ after: "{}\n" });
    expect(await consent.review(same)).toEqual({
      ok: false,
      proposalId: "p1",
      reason: "declined",
      message: "nothing to change",
    });
    expect(run).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(applyProposal).not.toHaveBeenCalled();
    expect(lines).toEqual([`info [config] no change needed in ${same.target.path}`]);
  });

  it("shows the diff, asks in a modal dialog, and writes nothing unless the user clicks Save", async () => {
    const run = vi.spyOn(vscode.commands, "executeCommand");
    const ask = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    const p = proposal();
    expect(await consent.review(p)).toEqual({ ok: false, proposalId: "p1", reason: "declined" });
    expect(fs.readFileSync(p.target.path, "utf8")).toBe("{}\n");
    expect(applyProposal).not.toHaveBeenCalled();

    // The diff: read-only documents of the proposal's own scheme, served from memory.
    const [command, left, right, title, options] = run.mock.calls[0] ?? [];
    expect(command).toBe("vscode.diff");
    expect(left).toMatchObject({ scheme: PROPOSAL_SCHEME, path: "/p1/current/models.json" });
    expect(right).toMatchObject({ scheme: PROPOSAL_SCHEME, path: "/p1/proposed/models.json" });
    expect(title).toBe("models.json: current ↔ proposed");
    expect(options).toEqual({ preview: true });
    expect(provider?.provideTextDocumentContent(left as { path: string })).toBe(p.before);
    expect(provider?.provideTextDocumentContent(right as { path: string })).toBe(p.after);
    expect(provider?.provideTextDocumentContent({ path: "/other" })).toBe("");

    // The question: modal, the changes listed, Save as the only button.
    expect(ask).toHaveBeenCalledTimes(1);
    const [message, dialog, ...buttons] = ask.mock.calls[0] as unknown as [string, vscode.MessageOptions, ...string[]];
    expect(message).toBe(`Save these changes to ${p.target.path}?`);
    expect(dialog.modal).toBe(true);
    expect(dialog.detail?.split("\n")[0]).toBe("• Add provider local");
    expect(dialog.detail).toContain("The Pi CLI reads the same file");
    expect(buttons).toEqual(["Save"]);

    // The log names the file and the change, never a value.
    expect(lines).toEqual([`info [config] declined: ${p.target.path} (provider-added(providerId=local))`]);
    expect(lines.join("\n")).not.toMatch(/10\.0\.0\.7|sk-x/);
  });

  it("writes on Save, keeps the old content as a backup and logs where", async () => {
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Save" as never);
    const p = proposal();
    const result = await consent.review(p);
    expect(result).toMatchObject({ ok: true, proposalId: "p1" });
    expect(fs.readFileSync(p.target.path, "utf8")).toBe(p.after);
    const backup = result.ok ? result.backupPath : undefined;
    expect(backup && fs.readFileSync(backup, "utf8")).toBe("{}\n");
    expect(lines).toEqual([
      `info [config] saved ${p.target.path} (provider-added(providerId=local)); previous content backed up to ${backup}`,
    ]);
  });

  it("says when it created a new file", async () => {
    const p = proposal({ exists: false });
    expect(await consent.applyConsented(p)).toMatchObject({ ok: true });
    expect(fs.readFileSync(p.target.path, "utf8")).toBe(p.after);
    expect(lines).toEqual([
      `info [config] saved ${p.target.path} (file-created(path=${p.target.path}); provider-added(providerId=local)); new file`,
    ]);
  });

  it("logs a refused write with its reason and leaves the file alone", async () => {
    const p = proposal();
    fs.writeFileSync(p.target.path, '{ "edited": true }\n');
    expect(await consent.applyConsented(p)).toMatchObject({ ok: false, reason: "stale" });
    expect(fs.readFileSync(p.target.path, "utf8")).toBe('{ "edited": true }\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^warn \[config\] not saved \(stale\): /);
    expect(lines[0]).toContain(p.target.path);
  });

  it("takes Pi's lock for settings.json only, and passes the caller's options on", async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    await consent.applyConsented(proposal({ name: "settings.json", kind: "settings.json" }), {
      validate,
      keepBackups: 2,
    });
    await consent.applyConsented(proposal({ name: "models.json" }));
    expect(vi.mocked(applyProposal).mock.calls.map(([, options]) => options)).toEqual([
      { backupDir, lock: "pi-settings", validate, keepBackups: 2 },
      { backupDir, lock: "none" },
    ]);
    expect(validate).toHaveBeenCalledWith(path.join(root, "settings.json"));
  });

  it("unregisters its documents on dispose", async () => {
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    await consent.review(proposal());
    consent.dispose();
    expect(unregistered).toHaveBeenCalledTimes(1);
    expect(provider?.provideTextDocumentContent({ path: "/p1/current/models.json" })).toBe("");
  });
});

describe("ProposalConsent diff documents", () => {
  it("keeps a diff's texts only while its editor is open", async () => {
    let provider: Provider | undefined;
    let onClose: ((document: { uri: { scheme: string; path: string } }) => void) | undefined;
    vi.spyOn(vscode.workspace, "registerTextDocumentContentProvider").mockImplementation(((_: string, p: Provider) => {
      provider = p;
      return { dispose() {} };
    }) as never);
    vi.spyOn(vscode.workspace, "onDidCloseTextDocument").mockImplementation(((listener: typeof onClose) => {
      onClose = listener;
      return { dispose() {} };
    }) as never);
    const uris: { scheme: string; path: string }[] = [];
    const originalFrom = vscode.Uri.from;
    onTestFinished(() => {
      Object.assign(vscode.Uri, { from: originalFrom });
    });
    Object.assign(vscode.Uri, {
      from: (parts: { scheme: string; path: string }) => {
        uris.push(parts);
        return parts;
      },
    });
    const consent = new ProposalConsent({ logger: { debug() {}, info() {}, warn() {}, error() {} }, backupDir: "/b" });
    const proposal = buildProposal({
      target: { kind: "models.json", path: "/agent/models.json", scope: "user", exists: true },
      kind: "add-provider",
      before: "{}\n",
      after: '{ "apiKey": "literal" }\n',
      summary: [],
    });
    await consent.openDiff(proposal);
    const [left, right] = uris;
    if (!left || !right || !provider || !onClose) throw new Error("not registered");
    expect(provider.provideTextDocumentContent(right)).toContain("literal");
    onClose({ uri: right });
    onClose({ uri: { scheme: "file", path: left.path } });
    expect(provider.provideTextDocumentContent(right)).toBe("");
    expect(provider.provideTextDocumentContent(left)).toBe("{}\n");
    consent.dispose();
    expect(provider.provideTextDocumentContent(left)).toBe("");
  });
});
