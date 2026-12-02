// Mode, model and thinking-level intents.

import { toModelOption } from "../models";
import { type HandlerTable, ok, withConnection } from "./context";

export const modelHandlers = {
  "mode.set": (ctx, intent) => ctx.setMode(intent.mode),

  "model.list": (ctx) =>
    withConnection(ctx, async (connection) => {
      const { models } = await connection.request("get_available_models", {});
      const current = ctx.current().model;
      return ok<"model.list">({ models: models.map((model) => toModelOption(model, current)) });
    }),

  "model.set": (ctx, intent) => ctx.setModel(intent.provider, intent.id),

  "thinking.set": (ctx, intent) => ctx.setThinking(intent.level),
} satisfies Partial<HandlerTable>;
