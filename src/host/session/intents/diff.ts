// Native diff intents: a pending proposal (editable, with Accept / Reject in the editor) or a finished edit
// (read-only, from the checkpoint blobs).

import { fail, type HandlerTable } from "./context";
import { historyOf } from "./rewind";

const unavailable = () => fail("failed", "the native diff is not available in this chat");

export const diffHandlers = {
  "approval.openDiff": (ctx, intent) => historyOf(ctx)?.openApprovalDiff(intent.id) ?? unavailable(),
  "open.diff": (ctx, intent) => historyOf(ctx)?.openToolDiff(intent.toolCallId) ?? unavailable(),
} satisfies Partial<HandlerTable>;
