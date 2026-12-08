// "Review diff and save": drafts become proposals, then each pending proposal is handed to the host, which shows its
// diff and asks before writing (the services' consent flow). One at a time: a write recomputes the others that
// touch the same file, so the next one is taken from the updated list.

import type { ApplyResult, ConfigProposal } from "@shared/proposals";
import * as l10n from "@vscode/l10n";
import { useMemo } from "react";
import { isSettingsRequestError, type SettingsClient, serverKey } from "./client";
import { useClient, useRun } from "./context";
import { currentDefaultKey, draftCount, mcpDraftRequest, modelDraftChanges } from "./drafts";
import { applyResultText, settingsErrorText } from "./labels";
import { basename } from "./parts";

const PATCH_WAIT_MS = 3_000;

function errorText(error: unknown): string {
  return isSettingsRequestError(error)
    ? settingsErrorText(error.code, error.detail)
    : settingsErrorText("internal", "");
}

/** Hands one proposal to the host's consent flow and reports the outcome. */
export async function applyProposal(
  client: SettingsClient,
  proposal: Pick<ConfigProposal, "id" | "target">,
): Promise<ApplyResult | undefined> {
  client.actions.setBusy("save", true);
  try {
    const { result } = await client.request("proposal.apply", { proposalId: proposal.id });
    const text = applyResultText(result, basename(proposal.target.path));
    if (text) {
      const tone = result.ok ? "success" : result.reason === "stale" ? "warning" : "error";
      client.actions.notify(tone, text);
    }
    return result;
  } catch (error) {
    if (!isSettingsRequestError(error) || error.code !== "disposed") client.actions.notify("error", errorText(error));
    return undefined;
  } finally {
    client.actions.setBusy("save", false);
  }
}

/** Turns every draft into a proposal. Returns false (and says why) when a draft cannot be proposed. */
export async function proposeDrafts(client: SettingsClient): Promise<boolean> {
  const { snapshot, drafts } = client.store.getState();
  if (!snapshot) return false;
  const created: string[] = [];
  try {
    for (const model of snapshot.models.configured) {
      const draft = drafts.models[model.key];
      if (!draft) continue;
      const { changes, invalid } = modelDraftChanges(model, draft);
      if (invalid.length > 0) {
        client.actions.notify("error", l10n.t("{0}: enter a whole number greater than 0.", model.key));
        return false;
      }
      if (Object.keys(changes).length > 0) {
        const reply = await client.request("models.proposeEdit", { modelKey: model.key, ...changes });
        created.push(reply.proposal.id);
      }
      client.actions.clearModelDraft(model.key);
    }
    if (drafts.defaultModel) {
      if (drafts.defaultModel !== currentDefaultKey(snapshot)) {
        const reply = await client.request("models.proposeDefault", { modelKey: drafts.defaultModel });
        created.push(reply.proposal.id);
      }
      client.actions.setDefaultDraft(undefined);
    }
    for (const server of snapshot.mcp.servers) {
      const key = serverKey(server.scope, server.name);
      const request = mcpDraftRequest(server, drafts.mcp[key]);
      if (request) {
        const reply = await client.request("mcp.proposeExposure", request);
        created.push(reply.proposal.id);
      }
      client.actions.clearMcpDraft(key);
    }
  } catch (error) {
    client.actions.notify("error", errorText(error));
    return false;
  }
  if (created.length > 0) {
    await client.waitFor(
      (state) => created.every((id) => state.snapshot?.proposals.some((p) => p.id === id) ?? false),
      PATCH_WAIT_MS,
    );
  }
  return true;
}

/** Proposes the drafts, then reviews every pending proposal in turn. Stops at the first one not saved. */
export async function saveAll(client: SettingsClient): Promise<void> {
  client.actions.setBusy("saveAll", true);
  try {
    if (!(await proposeDrafts(client))) return;
    const attempted = new Set<string>();
    for (;;) {
      const next = client.store.getState().snapshot?.proposals.find((p) => !attempted.has(p.id));
      if (!next) return;
      attempted.add(next.id);
      const result = await applyProposal(client, next);
      if (!result?.ok) return;
      await client.waitFor((state) => !state.snapshot?.proposals.some((p) => p.id === next.id), PATCH_WAIT_MS);
    }
  } finally {
    client.actions.setBusy("saveAll", false);
  }
}

/** Forgets every draft and pending proposal. */
/**
 * Drops every pending proposal and edit, once the host's modal confirmed it (nothing is dropped when the user
 * cancels there).
 */
export async function discardAll(client: SettingsClient): Promise<void> {
  const state = client.store.getState();
  const drafts = draftCount(state.drafts, state.snapshot);
  try {
    await client.request("proposal.discardAll", { drafts });
  } catch {
    return;
  }
  client.actions.clearDrafts();
}

/**
 * For explicit actions (add models, remove, apply a fix, add a preset, import): compute the proposal, then go
 * straight to the host's diff and consent dialog.
 */
export function useProposeAndReview(): <R extends { proposal?: ConfigProposal }>(
  key: string,
  propose: () => Promise<R>,
) => Promise<R | undefined> {
  const client = useClient();
  const run = useRun();
  return useMemo(
    () =>
      async <R extends { proposal?: ConfigProposal }>(key: string, propose: () => Promise<R>) => {
        const reply = await run(key, propose);
        if (reply?.proposal) await applyProposal(client, reply.proposal);
        return reply;
      },
    [client, run],
  );
}
