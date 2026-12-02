// Approval and extension-dialog intents.

import { done, type HandlerTable } from "./context";

export const approvalHandlers = {
  "approval.resolve": (ctx, intent) => {
    const options: { ruleId?: string; feedback?: string; similar?: boolean; similarIds?: string[] } = {};
    if (intent.ruleId !== undefined) options.ruleId = intent.ruleId;
    if (intent.feedback !== undefined) options.feedback = intent.feedback;
    if (intent.similar !== undefined) options.similar = intent.similar;
    if (intent.similarIds !== undefined) options.similarIds = intent.similarIds;
    const result = ctx.approvals.resolve(intent.id, intent.decision, options);
    return result.ok ? done() : { ok: false, error: result.error };
  },

  "dialog.value": (ctx, intent) => {
    const result = ctx.extui.answerValue(intent.id, intent.value);
    return result.ok ? done() : { ok: false, error: result.error };
  },

  "dialog.confirm": (ctx, intent) => {
    const result = ctx.extui.answerConfirm(intent.id, intent.confirmed);
    return result.ok ? done() : { ok: false, error: result.error };
  },

  "dialog.cancel": (ctx, intent) => {
    const result = ctx.extui.cancel(intent.id);
    return result.ok ? done() : { ok: false, error: result.error };
  },
} satisfies Partial<HandlerTable>;
