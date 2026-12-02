// Attachment intents: `mention.search`, `attach.add` / `attach.addImage` / `attach.set` / `attach.remove`, and the
// prompt assembly of `send` (the tray expanded into the message; see src/host/ide/prompt.ts for the format).

import type { IntentOf } from "@shared/protocol/intents";
import { checkImageData, pickProblems, type TrayPayload } from "../../ide/chips";
import { searchMentions } from "../../ide/mentions";
import { resolvePath, splitRange } from "../../ide/paths";
import type { IntentResult } from "../../ports";
import { asTrayHost, selectionPayload, type TrayHost } from "../tray";
import { done, type Failure, fail, type HandlerTable, ok, type SessionContext } from "./context";

type Host = SessionContext & TrayHost;

function host(ctx: SessionContext): Host | Failure {
  return asTrayHost(ctx) ?? fail("notReady", "attachments are not available in this chat");
}

function isFailure(value: Host | Failure): value is Failure {
  return "ok" in value && value.ok === false;
}

/**
 * Text that Pi runs as a command (`/name args` with a known name: an extension command, a prompt template or a
 * skill). It is sent as typed and the tray is left alone; any other text, even one starting with `/`, is a message.
 */
function isCommand(ctx: SessionContext, text: string): boolean {
  const match = /^\/(\S+)/.exec(text.trimStart());
  return match !== null && ctx.current().commands.some((command) => command.name === match[1]);
}

/**
 * `send` with the tray: the `on` chips are expanded into the message (and images become image parts), the user row
 * records what was typed and the chips, and the chips leave the tray once Pi accepted the message.
 */
export async function sendWithAttachments(
  ctx: SessionContext,
  intent: IntentOf<"send">,
): Promise<IntentResult<"send">> {
  const session = asTrayHost(ctx);
  if (!session || isCommand(ctx, intent.text)) return ctx.send(intent.text, intent.delivery);
  const prepared = session.tray.prepare(intent.text);
  if (!prepared) return ctx.send(intent.text, intent.delivery);
  const model = ctx.current().model;
  if (prepared.images.length > 0 && model && !model.vision) {
    ctx.uiAction({ t: "toast", toast: { level: "warning", code: "noVision" } });
    return fail("refused", `${model.provider}/${model.id} does not accept images`);
  }
  const result = await session.send(intent.text, intent.delivery, prepared);
  if (result.ok && result.data.disposition !== "handled") session.tray.commit(prepared);
  return result;
}

async function addAttachment(ctx: Host, intent: IntentOf<"attach.add">): Promise<IntentResult<"attach.add">> {
  const ide = ctx.ide;
  let payload: TrayPayload;
  switch (intent.source) {
    case "file":
    case "folder": {
      if (intent.path === undefined || intent.path.trim() === "") return fail("invalid", "attach.add: path required");
      const split = splitRange(intent.path);
      const abs = resolvePath(split.path, ctx.cwd);
      const kind = await ide.stat(abs);
      if (!kind) return fail("notFound", `${intent.path} does not exist`);
      payload =
        kind === "folder"
          ? { kind: "folder", abs }
          : split.range
            ? { kind: "file", abs, range: split.range }
            : { kind: "file", abs };
      break;
    }
    case "selection": {
      const selection = ide.selection();
      if (!selection || selection.text.trim() === "") return fail("notFound", "there is no editor selection");
      payload = selectionPayload(selection);
      break;
    }
    case "diagnostics": {
      const picked = pickProblems(ide, intent.path === undefined ? undefined : resolvePath(intent.path, ctx.cwd));
      if (!picked) return fail("notFound", "there are no errors or warnings");
      payload = { kind: "diagnostics", ...picked };
      break;
    }
    case "terminal": {
      const selected = await ide.terminalSelection();
      if (!selected || selected.text.trim() === "") return fail("notFound", "nothing is selected in the terminal");
      payload = selected.name
        ? { kind: "terminal", name: selected.name, text: selected.text }
        : { kind: "terminal", text: selected.text };
      break;
    }
  }
  return ok<"attach.add">({ id: ctx.tray.add(payload) });
}

export const attachmentHandlers = {
  "mention.search": async (ctx, intent) => {
    const session = host(ctx);
    if (isFailure(session)) return session;
    const items = await searchMentions(session.ide, {
      cwd: ctx.cwd,
      query: intent.query,
      ...(intent.limit !== undefined ? { limit: intent.limit } : {}),
    });
    return ok<"mention.search">({ items });
  },

  "attach.add": (ctx, intent) => {
    const session = host(ctx);
    return isFailure(session) ? session : addAttachment(session, intent);
  },

  "attach.addImage": (ctx, intent) => {
    const session = host(ctx);
    if (isFailure(session)) return session;
    const problem = checkImageData(intent.mime, intent.dataBase64);
    if (problem) return fail("invalid", `attach.addImage: ${problem}`);
    const model = ctx.current().model;
    if (model && !model.vision) {
      ctx.uiAction({ t: "toast", toast: { level: "warning", code: "noVision" } });
      return fail("refused", `${model.provider}/${model.id} does not accept images`);
    }
    const ref = ctx.bodies.image(intent.dataBase64, intent.mime, intent.name);
    const payload: TrayPayload = {
      kind: "image",
      mime: intent.mime,
      data: intent.dataBase64,
      ref,
      ...(intent.name ? { name: intent.name } : {}),
    };
    return ok<"attach.addImage">({ id: session.tray.add(payload) });
  },

  "attach.set": (ctx, intent) => {
    const session = host(ctx);
    if (isFailure(session)) return session;
    return session.tray.set(intent.id, intent.state) ? done() : fail("notFound", `attachment ${intent.id} is gone`);
  },

  "attach.remove": (ctx, intent) => {
    const session = host(ctx);
    if (isFailure(session)) return session;
    return session.tray.remove(intent.id) ? done() : fail("notFound", `attachment ${intent.id} is gone`);
  },
} satisfies Partial<HandlerTable>;
