// Plan completion, retrying a failed or cut-off reply, and editing an extension dialog's text in an editor tab.

import { fail, type HandlerTable } from "./context";
import { historyOf } from "./rewind";

const unavailable = () => fail("failed", "this action is not available in this chat");

export const planHandlers = {
  "plan.resolve": (ctx, intent) => historyOf(ctx)?.resolvePlan(intent.action, intent.feedback) ?? unavailable(),
  retry: (ctx, intent) => historyOf(ctx)?.retry(intent.rowId, intent.how) ?? unavailable(),
  "dialog.openInEditor": (ctx, intent) => historyOf(ctx)?.openDialogInEditor(intent.id) ?? unavailable(),
} satisfies Partial<HandlerTable>;
