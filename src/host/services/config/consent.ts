// VS Code side of "diff → consent → log" (docs/design/services.md §2). Thin adapter over ./apply.ts.
//
// Public API
//   new ProposalConsent({ logger, backupDir })
//     .review(proposal, options?)          native diff + modal "Save" (Cancel is implicit); writes only on Save
//     .openDiff(proposal)                  native diff of before/after (virtual documents, nothing on disk)
//     .applyConsented(proposal, options?)  write after consent obtained elsewhere (the settings webview's Apply)
//     .dispose()
//   describeSummaryItem(item)              localized one-line description of a ProposalSummaryItem
//
// Every write, refusal and failure is logged to the output channel: file, change codes, backup path. Values
// are never logged (only ids and names from the summary).

import path from "node:path";
import { NS } from "@shared/identity";
import { type ApplyResult, type ConfigProposal, isProposalEmpty, type ProposalSummaryItem } from "@shared/proposals";
import * as vscode from "vscode";
import { showWarningMessage } from "../../notifications";
import type { Logger } from "../../ports";
import { type ApplyOptions, applyProposal } from "./apply";

/** URI scheme of the read-only before/after documents shown in the diff editor. */
export const PROPOSAL_SCHEME = `${NS.toLowerCase()}-proposal`;

/** Summary parameters that are safe to log (ids and names, never values). */
const LOGGABLE_PARAMS = new Set(["providerId", "modelId", "modelKey", "server", "name", "path", "scope", "count"]);

export interface ConsentDeps {
  logger: Logger;
  /** `<extension global storage>/config-backups`. */
  backupDir: string;
}

export type ConsentApplyOptions = Pick<ApplyOptions, "validate" | "keepBackups">;

function param(item: ProposalSummaryItem, key: string): string {
  const value = item.params?.[key];
  return value === undefined ? "" : String(value);
}

/** Localized description of one summary line, for the consent dialog. */
export function describeSummaryItem(item: ProposalSummaryItem): string {
  switch (item.code) {
    case "provider-added":
      return vscode.l10n.t("Add provider {0}", param(item, "providerId"));
    case "provider-updated":
      return vscode.l10n.t("Change provider {0}", param(item, "providerId"));
    case "provider-removed":
      return vscode.l10n.t("Remove provider {0}", param(item, "providerId"));
    case "model-added":
      return vscode.l10n.t("Add model {0}", param(item, "modelKey"));
    case "model-updated":
      return vscode.l10n.t("Change model {0}", param(item, "modelKey"));
    case "model-removed":
      return vscode.l10n.t("Remove model {0}", param(item, "modelKey"));
    case "default-model-set":
      return vscode.l10n.t("Make {0} the default model", param(item, "modelKey"));
    case "compaction-override-set":
      return vscode.l10n.t("Set compaction for {0}", param(item, "modelKey"));
    case "compaction-override-removed":
      return vscode.l10n.t("Remove the compaction setting for {0}", param(item, "modelKey"));
    case "mcp-server-added":
      return vscode.l10n.t("Add MCP server {0}", param(item, "server") || param(item, "name"));
    case "mcp-server-updated":
      return vscode.l10n.t("Change MCP server {0}", param(item, "server") || param(item, "name"));
    case "mcp-server-removed":
      return vscode.l10n.t("Remove MCP server {0}", param(item, "server") || param(item, "name"));
    case "mcp-exposure-set":
      return vscode.l10n.t("Change how MCP server {0} exposes its tools", param(item, "server") || param(item, "name"));
    case "mcp-enabled-set":
      return vscode.l10n.t("Enable or disable MCP server {0}", param(item, "server") || param(item, "name"));
    case "file-created":
      return vscode.l10n.t("Create {0}", param(item, "path"));
  }
}

function logSummary(proposal: ConfigProposal): string {
  return proposal.summary
    .map((item) => {
      const params = Object.entries(item.params ?? {})
        .filter(([key]) => LOGGABLE_PARAMS.has(key))
        .map(([key, value]) => `${key}=${String(value)}`);
      return params.length > 0 ? `${item.code}(${params.join(", ")})` : item.code;
    })
    .join("; ");
}

/** Diff texts kept at most (current and proposed of a proposal are two): older ones are dropped first. */
const MAX_DOCUMENTS = 40;

export class ProposalConsent implements vscode.Disposable {
  /** Virtual documents of open diffs. Proposals can hold literal keys: each text goes when its editor closes. */
  private readonly documents = new Map<string, string>();
  private readonly registrations: vscode.Disposable[];

  constructor(private readonly deps: ConsentDeps) {
    this.registrations = [
      vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, {
        provideTextDocumentContent: (uri) => this.documents.get(uri.path) ?? "",
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (document.uri.scheme === PROPOSAL_SCHEME) this.documents.delete(document.uri.path);
      }),
    ];
  }

  private keep(documentPath: string, text: string): void {
    this.documents.delete(documentPath);
    this.documents.set(documentPath, text);
    for (const oldest of this.documents.keys()) {
      if (this.documents.size <= MAX_DOCUMENTS) break;
      this.documents.delete(oldest);
    }
  }

  /** Shows the proposal in VS Code's diff editor. Nothing is written. */
  async openDiff(proposal: ConfigProposal): Promise<void> {
    const name = path.basename(proposal.target.path);
    const left = vscode.Uri.from({ scheme: PROPOSAL_SCHEME, path: `/${proposal.id}/current/${name}` });
    const right = vscode.Uri.from({ scheme: PROPOSAL_SCHEME, path: `/${proposal.id}/proposed/${name}` });
    this.keep(left.path, proposal.before);
    this.keep(right.path, proposal.after);
    await vscode.commands.executeCommand("vscode.diff", left, right, vscode.l10n.t("{0}: current ↔ proposed", name), {
      preview: true,
    });
  }

  /**
   * Shows the diff and asks for explicit consent in a modal dialog. Writes only when the user clicks Save;
   * returns `{ ok: false, reason: "declined" }` otherwise.
   */
  async review(proposal: ConfigProposal, options: ConsentApplyOptions = {}): Promise<ApplyResult> {
    if (isProposalEmpty(proposal)) {
      this.deps.logger.info(`[config] no change needed in ${proposal.target.path}`);
      return { ok: false, proposalId: proposal.id, reason: "declined", message: "nothing to change" };
    }
    await this.openDiff(proposal);
    const save = vscode.l10n.t("Save");
    const detail = [
      ...proposal.summary.map((item) => `• ${describeSummaryItem(item)}`),
      "",
      vscode.l10n.t("The Pi CLI reads the same file, so this also changes how pi behaves in a terminal."),
      vscode.l10n.t("A backup of the current file is kept in the extension's storage."),
    ].join("\n");
    const choice = await showWarningMessage(
      vscode.l10n.t("Save these changes to {0}?", proposal.target.path),
      { modal: true, detail },
      save,
    );
    if (choice !== save) {
      this.deps.logger.info(`[config] declined: ${proposal.target.path} (${logSummary(proposal)})`);
      return { ok: false, proposalId: proposal.id, reason: "declined" };
    }
    return this.applyConsented(proposal, options);
  }

  /** Writes a proposal the user has already accepted (for example with the settings view's Apply button). */
  async applyConsented(proposal: ConfigProposal, options: ConsentApplyOptions = {}): Promise<ApplyResult> {
    const result = await applyProposal(proposal, {
      backupDir: this.deps.backupDir,
      lock: proposal.target.kind === "settings.json" ? "pi-settings" : "none",
      ...options,
    });
    const what = `${proposal.target.path} (${logSummary(proposal)})`;
    if (result.ok) {
      this.deps.logger.info(
        `[config] saved ${what}${result.backupPath ? `; previous content backed up to ${result.backupPath}` : "; new file"}`,
      );
    } else {
      this.deps.logger.warn(
        `[config] not saved (${result.reason}): ${what}${result.message ? `: ${result.message}` : ""}`,
      );
    }
    return result;
  }

  dispose(): void {
    for (const registration of this.registrations) registration.dispose();
    this.documents.clear();
  }
}
