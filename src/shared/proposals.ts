// Proposals for changing Pi's configuration files.
//
// Files under `~/.pi/agent/` and `.pi/` are shared with the Pi CLI, so Pi Atelier never edits them
// silently. Every change is computed as a `ConfigProposal`, shown to the user as a diff, and written
// only after explicit consent ("diff → consent → log"). See docs/design/services.md.

/** The configuration files Pi Atelier may offer to change. */
export type ConfigFileKind =
  /** `~/.pi/agent/models.json` */
  | "models.json"
  /** `~/.pi/agent/settings.json` */
  | "settings.json"
  /** `~/.pi/agent/mcp.json` */
  | "mcp.json"
  /** `<workspace>/.pi/mcp.json` (read by Pi only in trusted projects) */
  | "project-mcp.json";

/**
 * How Pi parses each file.
 *   json  — `JSON.parse`: no comments, no trailing commas.
 *   jsonc — `//` line comments and trailing commas are stripped first. Block comments are NOT
 *           supported by Pi, so they must never be written.
 */
export type ConfigFileFormat = "json" | "jsonc";

export const CONFIG_FILE_FORMAT: Record<ConfigFileKind, ConfigFileFormat> = {
  "models.json": "jsonc",
  "settings.json": "json",
  "mcp.json": "json",
  "project-mcp.json": "json",
};

export interface ConfigTarget {
  kind: ConfigFileKind;
  /** Absolute path. */
  path: string;
  scope: "user" | "project";
  /** False when applying the proposal creates the file. */
  exists: boolean;
}

export type ProposalKind =
  | "add-provider"
  | "update-provider"
  | "remove-provider"
  | "add-models"
  | "update-model"
  | "remove-model"
  | "set-default-model"
  | "set-compaction-override"
  | "remove-compaction-override"
  | "add-mcp-server"
  | "update-mcp-server"
  | "remove-mcp-server"
  | "import-mcp-servers";

/** One line of the human-readable summary. The UI localizes `code`; `params` fill its placeholders. */
export interface ProposalSummaryItem {
  code:
    | "provider-added"
    | "provider-updated"
    | "provider-removed"
    | "model-added"
    | "model-updated"
    | "model-removed"
    | "default-model-set"
    | "compaction-override-set"
    | "compaction-override-removed"
    | "mcp-server-added"
    | "mcp-server-updated"
    | "mcp-server-removed"
    | "mcp-exposure-set"
    | "mcp-enabled-set"
    | "file-created";
  params?: Record<string, string | number | boolean>;
}

/** What has to happen in running sessions after the file changed. */
export type ProposalFollowUp =
  /** Bridge op `refresh-models`, then `get_available_models`. */
  | "refresh-models"
  /** Bridge op `reload` (when idle; deferred to `agent_settled` while a run is active). */
  | "reload-session"
  /** The change is only picked up by a new Pi process. */
  | "restart-session";

export interface ConfigProposal {
  id: string;
  target: ConfigTarget;
  kind: ProposalKind;
  /**
   * SHA-256 (hex) of the file content the proposal was computed against, or null when the file did
   * not exist. Checked again immediately before writing; a mismatch makes the proposal stale.
   */
  baseHash: string | null;
  /** Full current text of the file ("" when it does not exist). */
  before: string;
  /** Full text after the change. Produced by minimal edits, so comments and formatting survive. */
  after: string;
  summary: ProposalSummaryItem[];
  /** True for every file listed here: the Pi CLI reads the same file. Shown next to the diff. */
  affectsCli: boolean;
  followUp: ProposalFollowUp[];
  createdAt: number;
}

export type ConsentDecision = "apply" | "discard";

/** The user's answer to a proposal. Nothing is written without `decision: "apply"`. */
export interface ConsentResult {
  proposalId: string;
  decision: ConsentDecision;
}

export type ApplyFailure =
  /** The user discarded the proposal. */
  | "declined"
  /** The file changed after the proposal was computed. Recompute and show the new diff. */
  | "stale"
  /** The current file does not parse; we refuse to edit what we cannot read. */
  | "parse-error"
  /** Pi rejected the result (`pi --list-models` / `pi mcp list --json`); the write was rolled back. */
  | "validation-failed"
  | "write-failed"
  /** Project files are not edited in an untrusted workspace. */
  | "untrusted-workspace"
  | "not-found";

export type ApplyResult =
  | {
      ok: true;
      proposalId: string;
      /** SHA-256 of the file as written. */
      newHash: string;
      /** Where the previous content was kept (extension global storage, five generations). */
      backupPath?: string;
    }
  | { ok: false; proposalId: string; reason: ApplyFailure; message?: string };

/** Whether a proposal can no longer be applied because the file changed underneath it. */
export function isProposalStale(proposal: Pick<ConfigProposal, "baseHash">, currentHash: string | null): boolean {
  return proposal.baseHash !== currentHash;
}

/** Whether applying a proposal would change anything. */
export function isProposalEmpty(proposal: Pick<ConfigProposal, "before" | "after">): boolean {
  return proposal.before === proposal.after;
}
