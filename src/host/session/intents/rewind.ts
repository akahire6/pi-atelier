// Checkpoint and session-tree intents: rewind (code / conversation / both), fork, branch switching, tree
// navigation and labels (by row, or by entry id for the session tree view). The work is done by the chat's SessionHistory (./history.ts).

import { fail, type HandlerTable, type SessionContext } from "./context";
import type { SessionHistory } from "./history";

/** The chat's history, when the session provides one (ChatSessionImpl does). */
export function historyOf(ctx: SessionContext): SessionHistory | undefined {
  return (ctx as SessionContext & { history?: SessionHistory }).history;
}

const unavailable = () => fail("failed", "checkpoints and the session tree are not available in this chat");

export const rewindHandlers = {
  rewind: (ctx, intent) => historyOf(ctx)?.rewind(intent.rowId, intent.what) ?? unavailable(),
  fork: (ctx, intent) => historyOf(ctx)?.fork(intent.rowId) ?? unavailable(),
  "branch.switch": (ctx, intent) => historyOf(ctx)?.switchBranch(intent.rowId, intent.index) ?? unavailable(),
  "tree.navigate": (ctx, intent) =>
    historyOf(ctx)?.navigateTree(intent.entryId, intent.summarize, intent.instructions) ?? unavailable(),
  "label.set": (ctx, intent) => historyOf(ctx)?.setLabel(intent.rowId, intent.label) ?? unavailable(),
  "label.setEntry": (ctx, intent) => historyOf(ctx)?.setEntryLabel(intent.entryId, intent.label) ?? unavailable(),
  "fork.entry": (ctx, intent) => historyOf(ctx)?.forkEntry(intent.entryId) ?? unavailable(),
} satisfies Partial<HandlerTable>;
