// Conversation intents: send, stop, user shell commands, compaction, built-in slash commands.

import nodePath from "node:path";
import { mayTouchDisk } from "@shared/approval";
import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol/common";
import { INCOGNITO_UNAVAILABLE_COMMANDS } from "../models";
import { sendWithAttachments } from "./attachments";
import { done, fail, type HandlerTable, withConnection } from "./context";

export const conversationHandlers = {
  send: (ctx, intent) => {
    if (intent.text.trim() === "") return fail("invalid", "send: empty message");
    // The tray's `on` chips are expanded into the message (src/host/ide/prompt.ts).
    return sendWithAttachments(ctx, intent);
  },

  abort: async (ctx) => {
    await ctx.stop();
    return done();
  },

  bash: (ctx, intent) => ctx.runUserBash(intent.command, intent.excludeFromContext),

  "bash.abort": (ctx) =>
    withConnection(ctx, async (connection) => {
      await connection.request("abort_bash", {});
      return done();
    }),

  "retry.abort": (ctx) =>
    withConnection(ctx, async (connection) => {
      await connection.request("abort_retry", {});
      return done();
    }),

  compact: (ctx, intent) => ctx.compact(intent.instructions),

  "autoCompact.set": (ctx, intent) => ctx.setAutoCompact(intent.enabled),

  "slash.run": async (ctx, intent) => {
    const args = intent.args?.trim() ?? "";
    if (ctx.incognito && INCOGNITO_UNAVAILABLE_COMMANDS.has(intent.name)) {
      return fail("refused", `/${intent.name} is not available in an incognito chat`);
    }
    switch (intent.name) {
      case "compact": {
        const result = await ctx.compact(args === "" ? undefined : args);
        return result.ok ? done() : result;
      }
      case "model":
        ctx.uiAction({ t: "openPicker", picker: "model" });
        return done();
      case "thinking":
        ctx.uiAction({ t: "openPicker", picker: "thinking" });
        return done();
      case "mode": {
        if (args === "") {
          ctx.uiAction({ t: "openPicker", picker: "mode" });
          return done();
        }
        if (!(PERMISSION_MODES as readonly string[]).includes(args)) return fail("invalid", `unknown mode ${args}`);
        const result = await ctx.setMode(args as PermissionMode);
        return result.ok ? done() : result;
      }
      case "name":
        if (args === "") return fail("invalid", "/name needs a name");
        return ctx.setSessionName(args);
      case "copy":
        return withConnection(ctx, async (connection) => {
          const { text } = await connection.request("get_last_assistant_text", {});
          if (text === null) return fail("notFound", "no assistant message to copy");
          await ctx.deps.actions.copyToClipboard(text);
          ctx.uiAction({ t: "toast", toast: { level: "info", code: "copied" } });
          return done();
        });
      case "export":
        return withConnection(ctx, async (connection) => {
          const { path } = await connection.request("export_html", {});
          // Pi writes `pi-session-….html` in its working directory and answers with that path, often relative.
          const target = exportedFile(path, ctx.cwd);
          if (target === undefined) return fail("failed", "Pi reported an unexpected export path");
          await ctx.deps.actions.openFile(target);
          return done();
        });
      case "tree": {
        // The Session tree view shows (and navigates) the tree of the focused chat.
        const actions = ctx.deps.actions;
        if (!actions.focusSessionTree) return fail("failed", "/tree is not available here");
        await actions.focusSessionTree();
        return done();
      }
      default:
        return fail("failed", `/${intent.name} is not available yet`);
    }
  },
} satisfies Partial<HandlerTable>;

/**
 * The file Pi's `export_html` wrote, checked before it is opened (security audit 2026-12-03, B-14): an `.html` file
 * inside the chat's working directory, on a local disk. Undefined for anything else.
 */
export function exportedFile(value: unknown, cwd: string): string | undefined {
  if (typeof value !== "string" || !/\.html?$/i.test(value)) return undefined;
  const absolute = nodePath.resolve(cwd, value);
  const inside = nodePath.relative(nodePath.resolve(cwd), absolute);
  if (inside === "" || inside.startsWith("..") || nodePath.isAbsolute(inside)) return undefined;
  return mayTouchDisk(absolute, { workspaceFolders: [cwd] }) ? absolute : undefined;
}
