// The settings webview's `mcp.*` intents (src/shared/protocol/settings.ts) mapped onto McpService.
// The settings controller owns the proposal list and `proposal.apply`; for MCP proposals it calls
// `McpService.apply(proposal)`, which shows the diff and asks in the host's modal before writing, then verifies the
// file, offers a rollback and reloads sessions.

import { isSafeMcpName, type McpValidationError } from "@shared/mcp";
import { hasUnsafeKey, isUnsafeKey } from "@shared/objectKeys";
import type { ConfigProposal } from "@shared/proposals";
import type {
  SettingsError,
  SettingsIntentName,
  SettingsIntentRequest,
  SettingsIntentResponse,
} from "@shared/protocol/settings";
import type { McpProposalError, ProposalOutcome } from "./edits";
import type { McpService } from "./service";

export type McpIntentName = Extract<SettingsIntentName, `mcp.${string}`>;

export type McpIntentResult<K extends McpIntentName> =
  | { ok: true; data: SettingsIntentResponse<K> }
  | { ok: false; error: SettingsError };

export interface McpIntentContext {
  /** Present while a chat session runs: `/mcp login` / `/mcp logout` go through it. */
  sendSlashCommand?: (command: string) => Promise<void>;
  remote: boolean;
  openExternal(url: string): Promise<unknown>;
}

export function isMcpIntent(name: string): name is McpIntentName {
  return name.startsWith("mcp.");
}

/** Whether a proposal changes an `mcp.json` (apply it through McpService). */
export function isMcpProposal(proposal: ConfigProposal): boolean {
  return proposal.target.kind === "mcp.json" || proposal.target.kind === "project-mcp.json";
}

export function settingsErrorFor(error: McpProposalError): SettingsError {
  switch (error.kind) {
    case "validation":
      return { code: "invalid-input", message: `${error.error.code}: ${error.error.name}` };
    case "parse-error":
      return { code: "file-parse-error", ...(error.detail ? { message: error.detail } : {}) };
    case "not-found":
      return { code: "not-found", message: error.name };
    case "unknown":
      return { code: "not-found", message: error.id };
    case "read-only":
      return { code: "read-only", message: error.replacedBy };
    case "untrusted-workspace":
      return { code: "untrusted-workspace" };
    case "no-workspace":
      return { code: "invalid-input", message: "no workspace folder" };
    case "no-change":
      return { code: "invalid-input", message: "nothing to change" };
  }
}

/** For intents whose reply carries a validation error instead of failing. */
function withValidation(
  outcome: ProposalOutcome,
): { ok: true; data: { proposal?: ConfigProposal; error?: McpValidationError } } | { ok: false; error: SettingsError } {
  if (outcome.ok) return { ok: true, data: { proposal: outcome.proposal } };
  if (outcome.error.kind === "validation") return { ok: true, data: { error: outcome.error.error } };
  return { ok: false, error: settingsErrorFor(outcome.error) };
}

function proposalOnly(
  outcome: ProposalOutcome,
): { ok: true; data: { proposal: ConfigProposal } } | { ok: false; error: SettingsError } {
  return outcome.ok
    ? { ok: true, data: { proposal: outcome.proposal } }
    : { ok: false, error: settingsErrorFor(outcome.error) };
}

/** Why an MCP intent's payload is refused, or undefined when it may be handled. */
function invalidMcpPayload(name: McpIntentName, payload: Record<string, unknown>): string | undefined {
  if (hasUnsafeKey(payload)) return "the request uses a reserved key";
  const named = [
    "mcp.proposeUpdate",
    "mcp.proposeRemove",
    "mcp.proposeHomeCwd",
    "mcp.proposeExposure",
    "mcp.login",
    "mcp.logout",
  ];
  if (named.includes(name) && !isSafeMcpName(payload.name)) return "not a valid server name";
  // Other invalid draft names come back as a validation error the form can show.
  const draftName = (payload.draft as { name?: unknown } | undefined)?.name;
  if (typeof draftName === "string" && isUnsafeKey(draftName)) return "not a valid server name";
  const names = payload.names;
  if (names !== undefined && (!Array.isArray(names) || !names.every((n) => isSafeMcpName(n)))) {
    return "not a valid server name";
  }
  return undefined;
}

export async function handleMcpIntent<K extends McpIntentName>(
  service: McpService,
  name: K,
  payload: SettingsIntentRequest<K>,
  context: McpIntentContext,
): Promise<McpIntentResult<K>> {
  // Each branch returns the reply type of its own intent; the map type cannot be narrowed by `name`.
  const reply = async (): Promise<McpIntentResult<McpIntentName>> => {
    // Names come from the webview: a server name must be one Pi accepts and never `__proto__`, `constructor` or
    // `prototype`, which reach Object.prototype as property names (security audit B-6).
    const invalid = invalidMcpPayload(name, payload as Record<string, unknown>);
    if (invalid !== undefined) return { ok: false, error: { code: "invalid-input", message: invalid } };
    switch (name) {
      case "mcp.refresh": {
        const status = await service.refreshStatus();
        if (!status.ok && status.failure === "spawn")
          return { ok: false, error: { code: "pi-not-found", message: status.detail } };
        if (!status.ok && status.failure === "timeout") return { ok: false, error: { code: "timeout" } };
        return { ok: true, data: {} };
      }
      case "mcp.proposeAdd": {
        const req = payload as SettingsIntentRequest<"mcp.proposeAdd">;
        return withValidation(await service.proposeAdd(req.draft));
      }
      case "mcp.proposeUpdate": {
        const req = payload as SettingsIntentRequest<"mcp.proposeUpdate">;
        return withValidation(await service.proposeUpdate(req.name, req.scope, req.draft));
      }
      case "mcp.proposeRemove": {
        const req = payload as SettingsIntentRequest<"mcp.proposeRemove">;
        return proposalOnly(await service.proposeRemove(req.name, req.scope));
      }
      case "mcp.proposeHomeCwd": {
        const req = payload as SettingsIntentRequest<"mcp.proposeHomeCwd">;
        return proposalOnly(await service.proposeHomeCwd(req.name));
      }
      case "mcp.proposeExposure": {
        const req = payload as SettingsIntentRequest<"mcp.proposeExposure">;
        const patch = {
          ...(req.exposure !== undefined ? { exposure: req.exposure } : {}),
          ...(req.toolExposure !== undefined ? { toolExposure: req.toolExposure } : {}),
          ...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
        };
        return proposalOnly(await service.proposeSettings(req.name, req.scope, patch));
      }
      case "mcp.scanImports":
        return { ok: true, data: { candidates: service.scanImports() } };
      case "mcp.proposeImport": {
        const req = payload as SettingsIntentRequest<"mcp.proposeImport">;
        const result = await service.proposeImport({
          candidateId: req.candidateId,
          names: req.names,
          scope: req.scope,
          ...(req.urlOverrides ? { urlOverrides: req.urlOverrides } : {}),
        });
        if (result.outcome && !result.outcome.ok && result.outcome.error.kind !== "validation") {
          return { ok: false, error: settingsErrorFor(result.outcome.error) };
        }
        const errors = [...result.errors];
        if (result.outcome && !result.outcome.ok && result.outcome.error.kind === "validation") {
          errors.push(result.outcome.error.error);
        }
        return {
          ok: true,
          data: { ...(result.outcome?.ok ? { proposal: result.outcome.proposal } : {}), errors },
        };
      }
      case "mcp.proposePreset": {
        const req = payload as SettingsIntentRequest<"mcp.proposePreset">;
        // The webview has no key-entry intent: the entry keeps its `${VAR}` reference (see missingEnv).
        return proposalOnly(await service.proposePreset(req.presetId));
      }
      case "mcp.login": {
        const req = payload as SettingsIntentRequest<"mcp.login">;
        const outcome = await service.signIn(req.name, {
          remote: context.remote,
          openExternal: context.openExternal,
          ...(context.sendSlashCommand ? { sendSlashCommand: context.sendSlashCommand } : {}),
        });
        return { ok: true, data: { started: outcome.via === "session" || outcome.ok } };
      }
      case "mcp.logout": {
        const req = payload as SettingsIntentRequest<"mcp.logout">;
        const result = await service.signOut(req.name, {
          ...(context.sendSlashCommand ? { sendSlashCommand: context.sendSlashCommand } : {}),
        });
        return result.ok ? { ok: true, data: {} } : { ok: false, error: { code: "internal", message: result.message } };
      }
      default:
        return { ok: false, error: { code: "invalid-input", message: `unknown intent ${String(name)}` } };
    }
  };
  try {
    return (await reply()) as McpIntentResult<K>;
  } catch (error) {
    return { ok: false, error: { code: "internal", message: error instanceof Error ? error.message : String(error) } };
  }
}
