// Pure helpers for unsaved edits: what a draft changes compared with the snapshot, and the intent payload that
// turns it into a proposal.

import type { McpExposure } from "@shared/mcp";
import type { ConfiguredModel, ModelKey } from "@shared/models";
import type { ConfigProposal } from "@shared/proposals";
import type { McpServerVM, SettingsIntentRequest, SettingsSnapshot } from "@shared/protocol/settings";
import { type Drafts, type McpDraft, type ModelDraft, serverKey } from "./client";

export type ModelChanges = Omit<SettingsIntentRequest<"models.proposeEdit">, "modelKey">;

/** A whole number above zero typed into a field, or undefined. */
export function parsePositiveInt(text: string): number | undefined {
  const trimmed = text.trim().replace(/[,_\s]/g, "");
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export interface ModelDraftResult {
  changes: ModelChanges;
  /** Fields whose typed value is not a positive whole number. */
  invalid: ("contextWindow" | "maxTokens")[];
}

/** What a model row's draft changes. Empty `changes` and no `invalid` means the row is clean. */
export function modelDraftChanges(model: ConfiguredModel, draft: ModelDraft | undefined): ModelDraftResult {
  const changes: ModelChanges = {};
  const invalid: ModelDraftResult["invalid"] = [];
  if (!draft) return { changes, invalid };
  for (const field of ["contextWindow", "maxTokens"] as const) {
    const text = draft[field];
    if (text === undefined) continue;
    const value = parsePositiveInt(text);
    if (value === undefined) {
      if (text.trim() !== "" || model[field] !== undefined) invalid.push(field);
      continue;
    }
    if (value !== model[field]) changes[field] = value;
  }
  if (draft.reasoning !== undefined && draft.reasoning !== model.reasoning) changes.reasoning = draft.reasoning;
  if (draft.vision !== undefined && draft.vision !== model.vision) changes.vision = draft.vision;
  return { changes, invalid };
}

export function isModelDirty(model: ConfiguredModel, draft: ModelDraft | undefined): boolean {
  const { changes, invalid } = modelDraftChanges(model, draft);
  return invalid.length > 0 || Object.keys(changes).length > 0;
}

export function currentDefaultKey(snapshot: SettingsSnapshot): ModelKey | undefined {
  const d = snapshot.models.defaultModel;
  return d ? `${d.providerId}/${d.modelId}` : undefined;
}

/** The exposure Pi applies when the entry sets none. */
export const DEFAULT_EXPOSURE: McpExposure = "codemode";

/** The `mcp.proposeExposure` payload for a server's draft, or undefined when nothing changes. */
export function mcpDraftRequest(
  server: McpServerVM,
  draft: McpDraft | undefined,
): SettingsIntentRequest<"mcp.proposeExposure"> | undefined {
  if (!draft) return undefined;
  const request: SettingsIntentRequest<"mcp.proposeExposure"> = { name: server.name, scope: server.scope };
  let changed = false;
  if (draft.enabled !== undefined && draft.enabled !== (server.enabled !== false)) {
    request.enabled = draft.enabled;
    changed = true;
  }
  if (draft.exposure !== undefined && draft.exposure !== (server.exposure ?? DEFAULT_EXPOSURE)) {
    request.exposure = draft.exposure;
    changed = true;
  }
  if (draft.toolExposure) {
    const merged: Record<string, McpExposure> = { ...(server.toolExposure ?? {}) };
    for (const [tool, exposure] of Object.entries(draft.toolExposure)) {
      if (exposure === null) delete merged[tool];
      else merged[tool] = exposure;
    }
    if (JSON.stringify(sortKeys(merged)) !== JSON.stringify(sortKeys(server.toolExposure ?? {}))) {
      request.toolExposure = merged;
      changed = true;
    }
  }
  return changed ? request : undefined;
}

function sortKeys(record: Record<string, McpExposure>): [string, McpExposure][] {
  return Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
}

/** Number of unsaved edits: changed model rows, a new default model, changed MCP servers. */
export function draftCount(drafts: Drafts, snapshot: SettingsSnapshot | null): number {
  if (!snapshot) return 0;
  let count = 0;
  for (const model of snapshot.models.configured) if (isModelDirty(model, drafts.models[model.key])) count++;
  if (drafts.defaultModel && drafts.defaultModel !== currentDefaultKey(snapshot)) count++;
  for (const server of snapshot.mcp.servers) {
    if (mcpDraftRequest(server, drafts.mcp[serverKey(server.scope, server.name)])) count++;
  }
  return count;
}

/** Pending proposals that mention a model (to mark its row). */
export function proposalsForModel(proposals: readonly ConfigProposal[], key: ModelKey): ConfigProposal[] {
  return proposals.filter((proposal) => proposal.summary.some((item) => item.params?.modelKey === key));
}

/** Pending proposals that mention an MCP server. */
export function proposalsForServer(proposals: readonly ConfigProposal[], name: string): ConfigProposal[] {
  return proposals.filter(
    (proposal) =>
      (proposal.target.kind === "mcp.json" || proposal.target.kind === "project-mcp.json") &&
      proposal.summary.some((item) => item.params?.server === name || item.params?.name === name),
  );
}

/** Estimated tokens added to every request by the directly declared tools of enabled servers. */
export function totalDirectTokens(servers: readonly McpServerVM[]): number {
  return servers.reduce((sum, server) => sum + (server.enabled === false ? 0 : (server.directToolTokens ?? 0)), 0);
}
