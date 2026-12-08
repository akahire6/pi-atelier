// The unsaved-changes bar: pending proposals (computed by the host, waiting for consent) and drafts (edits in this
// view). "Review diff and save" turns drafts into proposals and lets the host show each diff and ask; nothing is
// written before that.

import type { ConfigProposal } from "@shared/proposals";
import * as l10n from "@vscode/l10n";
import { Banner, Button, IconButton } from "../ui";
import { useClient, useRun, useSettings, useShallow } from "./context";
import { draftCount } from "./drafts";
import { discardAll, saveAll } from "./flow";
import { summaryText } from "./labels";
import { basename, Mono } from "./parts";

const NO_PROPOSALS: ConfigProposal[] = [];

function ProposalItem({ proposal, stale }: { proposal: ConfigProposal; stale: boolean }) {
  const client = useClient();
  const run = useRun();
  const saving = useSettings((state) => "save" in state.busy);
  return (
    <li className="pia-settings__proposal">
      <div className="pia-settings__proposal-head">
        <Mono title={proposal.target.path}>{basename(proposal.target.path)}</Mono>
        <span className="pia-settings__proposal-actions">
          <Button
            size="sm"
            variant="ghost"
            icon="diff"
            onClick={() =>
              void run(`diff:${proposal.id}`, () => client.request("proposal.openDiff", { proposalId: proposal.id }))
            }
          >
            {l10n.t("Show diff")}
          </Button>
          <IconButton
            icon="discard"
            label={l10n.t("Discard this change")}
            disabled={saving}
            onClick={() =>
              void run(`discard:${proposal.id}`, () => client.request("proposal.discard", { proposalId: proposal.id }))
            }
          />
        </span>
      </div>
      <ul className="pia-settings__summary">
        {proposal.summary.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: summary lines have no identity of their own
          <li key={index}>{summaryText(item)}</li>
        ))}
      </ul>
      {stale && (
        <p className="pia-settings__hint pia-prose">
          {l10n.t("The file changed on disk after this change was prepared. Saving prepares it again for review.")}
        </p>
      )}
    </li>
  );
}

export function ProposalsBar() {
  const client = useClient();
  const proposals = useSettings((state) => state.snapshot?.proposals ?? NO_PROPOSALS);
  const drafts = useSettings((state) => draftCount(state.drafts, state.snapshot));
  const stalePaths = useSettings(
    useShallow((state) => {
      const s = state.snapshot;
      if (!s) return [] as string[];
      return [s.models.file, s.mcp.userFile, s.mcp.projectFile].filter((f) => f.changedOnDisk).map((f) => f.path);
    }),
  );
  const saving = useSettings((state) => "saveAll" in state.busy || "save" in state.busy);
  const count = proposals.length + drafts;
  if (count === 0) return null;
  return (
    <section className="pia-settings__bar" aria-label={l10n.t("Unsaved changes")}>
      <Banner
        tone="warning"
        live="none"
        title={count === 1 ? l10n.t("1 unsaved change") : l10n.t("{0} unsaved changes", count)}
        actions={
          <>
            <Button variant="primary" busy={saving} disabled={saving} onClick={() => void saveAll(client)}>
              {l10n.t("Review diff and save")}
            </Button>
            <Button variant="danger" disabled={saving} onClick={() => void discardAll(client)}>
              {l10n.t("Discard")}
            </Button>
          </>
        }
      >
        <p className="pia-prose pia-settings__bar-note">
          {l10n.t(
            "Nothing is written until you review each diff and save it. The Pi CLI reads the same files, so it sees the changes too.",
          )}
        </p>
        {drafts > 0 && (
          <p className="pia-prose pia-settings__bar-note">
            {drafts === 1 ? l10n.t("1 edit in this view") : l10n.t("{0} edits in this view", drafts)}
          </p>
        )}
        {proposals.length > 0 && (
          <ul className="pia-settings__proposals">
            {proposals.map((proposal) => (
              <ProposalItem key={proposal.id} proposal={proposal} stale={stalePaths.includes(proposal.target.path)} />
            ))}
          </ul>
        )}
      </Banner>
    </section>
  );
}
