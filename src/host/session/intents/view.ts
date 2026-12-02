// Transcript and navigation intents: paging, deferred bodies and images, copy, opening files and links.

import path from "node:path";
import { done, fail, type HandlerTable, ok } from "./context";

export const viewHandlers = {
  "rows.loadBefore": (ctx) => ok<"rows.loadBefore">({ loaded: ctx.transcript.loadBefore() }),

  "body.get": (ctx, intent) => {
    const blocks = ctx.bodies.get(intent.key);
    return blocks ? ok<"body.get">({ blocks }) : fail("notFound", `body ${intent.key} is not available`);
  },

  "image.get": (ctx, intent) => {
    const image = ctx.bodies.getImage(intent.id);
    return image ? ok<"image.get">(image) : fail("notFound", `image ${intent.id} is not available`);
  },

  copy: async (ctx, intent) => {
    await ctx.deps.actions.copyToClipboard(intent.text);
    ctx.uiAction({ t: "toast", toast: { level: "info", code: "copied" } });
    return done();
  },

  "open.file": async (ctx, intent) => {
    const abs = path.resolve(ctx.cwd, intent.path);
    const range: { line?: number; endLine?: number } = {};
    if (intent.line !== undefined) range.line = intent.line;
    if (intent.endLine !== undefined) range.endLine = intent.endLine;
    await ctx.deps.actions.openFile(abs, intent.line === undefined ? undefined : range);
    return done();
  },

  "open.link": async (ctx, intent) => {
    const opened = await ctx.deps.actions.openLink(intent.url);
    return opened ? done() : fail("refused", "link scheme not allowed");
  },

  "open.settings": async (ctx, intent) => {
    await ctx.deps.actions.openSettings(intent.tab);
    return done();
  },

  "open.logs": (ctx) => {
    ctx.deps.actions.showLogs();
    return done();
  },

  "open.sessionFile": async (ctx) => {
    const file = ctx.current().session?.file;
    if (!file) return fail("notFound", "the session has no file yet");
    await ctx.deps.actions.openFile(file);
    return done();
  },

  "open.terminal": async (ctx) => {
    await ctx.deps.actions.openInTerminal(ctx.cwd, ctx.current().session?.file);
    return done();
  },
} satisfies Partial<HandlerTable>;
