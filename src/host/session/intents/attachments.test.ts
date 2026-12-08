import path from "node:path";
import type { Intent, IntentKind } from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import type { AgentMessage } from "@shared/protocol/pi-rpc";
import type { UserRowVM } from "@shared/protocol/viewmodel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeIde, selectionOf } from "../../ide/testing";
import type { IntentResult } from "../../ports";
import { ChatSessionImpl } from "../chatSession";
import { ev, messageStart } from "../testing/events";
import { type FakeConnection, fakeDeps, LOCAL_PI_MODEL } from "../testing/fakes";
import { NOW } from "../testing/harness";

// A native absolute path (C:\work\app on Windows): typed paths resolve against it to the editor's files.
const CWD = path.resolve("/work/app");
const at = (rel: string) => path.join(CWD, rel);
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const VISION_MODEL = { ...LOCAL_PI_MODEL, id: "qwen-vl", input: ["text", "image"] };

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

async function start(options: { vision?: boolean; setup?: (connection: FakeConnection) => void } = {}) {
  const ide = new FakeIde().withFiles(CWD, ["src/auth.ts", "src/api.ts", "src/lib/util.ts", "README.md"]);
  const env = fakeDeps({
    launcher: {
      setup: (connection) => {
        if (options.vision) connection.state.model = VISION_MODEL;
        options.setup?.(connection);
      },
    },
  });
  const session = new ChatSessionImpl({ cwd: CWD, key: "k1" }, { ...env.deps, ide }, { readFile: async () => null });
  const ui: UiAction[] = [];
  session.onUiAction((action) => ui.push(action));
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(50);
    await session.settled();
  };
  session.setVisible(true);
  await settle();
  const intent = async <K extends IntentKind>(value: Extract<Intent, { kind: K }>): Promise<IntentResult<K>> => {
    let finished = false;
    const promise = session.handleIntent(value).finally(() => {
      finished = true;
    });
    for (let i = 0; i < 50 && !finished; i++) await vi.advanceTimersByTimeAsync(10);
    return promise;
  };
  return {
    ide,
    env,
    session,
    ui,
    settle,
    intent,
    get conn(): FakeConnection {
      return env.launcher.connection;
    },
    prompts(): Record<string, unknown>[] {
      return env.launcher.connection.requests.filter((r) => r.type === "prompt").map((r) => r.params);
    },
    tray() {
      return session.current().tray;
    },
  };
}

describe("mention.search", () => {
  it("returns special items, files and folders", async () => {
    const r = await start();
    r.ide.selectionValue = selectionOf(at("src/auth.ts"), 3, ["a"]);
    const result = await r.intent({ kind: "mention.search", query: "", limit: 4 });
    expect(result).toMatchObject({ ok: true });
    const items = result.ok ? result.data.items : [];
    expect(items).toHaveLength(4);
    expect(items[0]).toEqual({ kind: "selection", label: "Selection", detail: "src/auth.ts:3" });
    const auth = await r.intent({ kind: "mention.search", query: "auth" });
    expect(auth.ok && auth.data.items[0]).toEqual({
      kind: "file",
      label: "auth.ts",
      detail: "src/auth.ts",
      path: "src/auth.ts",
    });
  });
});

describe("attach.add", () => {
  it("adds files, folders and file ranges, and refuses what does not exist", async () => {
    const r = await start();
    expect(await r.intent({ kind: "attach.add", source: "file", path: "src/auth.ts" })).toMatchObject({ ok: true });
    expect(await r.intent({ kind: "attach.add", source: "folder", path: "src/lib/" })).toMatchObject({ ok: true });
    expect(await r.intent({ kind: "attach.add", source: "file", path: "src/api.ts#L5-L9" })).toMatchObject({
      ok: true,
    });
    // Explorer passes absolute paths; a folder sent as "file" is still a folder.
    expect(await r.intent({ kind: "attach.add", source: "file", path: at("src/lib") })).toMatchObject({ ok: true });
    expect(r.tray().map((c) => `${c.kind}:${c.detail}`)).toEqual([
      "file:src/auth.ts",
      "folder:src/lib/",
      "file:src/api.ts#L5-L9",
    ]);
    expect(await r.intent({ kind: "attach.add", source: "file", path: "nope.ts" })).toEqual({
      ok: false,
      error: { code: "notFound", message: "nope.ts does not exist" },
    });
  });

  it("adds the selection, problems and terminal selection, or says there is none", async () => {
    const r = await start();
    for (const source of ["selection", "diagnostics", "terminal"] as const) {
      expect(await r.intent({ kind: "attach.add", source })).toMatchObject({ ok: false, error: { code: "notFound" } });
    }
    r.ide.selectionValue = selectionOf(
      at("src/auth.ts"),
      1,
      Array.from({ length: 300 }, () => "x"),
    );
    r.ide.problems = [{ abs: at("src/api.ts"), line: 2, column: 1, severity: "error", message: "bad" }];
    r.ide.terminal = { text: "$ make\nerror", name: "bash" };
    for (const source of ["selection", "diagnostics", "terminal"] as const) {
      expect(await r.intent({ kind: "attach.add", source })).toMatchObject({ ok: true });
    }
    expect(r.tray().map((c) => `${c.kind}:${c.label}:${c.state}:${c.origin}`)).toEqual([
      "selection:auth.ts:1-300:on:user",
      "diagnostics:app (1):on:user",
      "terminal:bash:on:user",
    ]);
  });

  it("refuses a file or folder without a path", async () => {
    const r = await start();
    // parseIntent guards the wire; a direct call without a path still fails cleanly.
    const result = await r.intent({ kind: "attach.add", source: "file" } as Extract<Intent, { kind: "attach.add" }>);
    expect(result).toMatchObject({ ok: false, error: { code: "invalid" } });
  });
});

describe("attach.addImage", () => {
  it("refuses data that is not an image of the declared type", async () => {
    const r = await start({ vision: true });
    expect(await r.intent({ kind: "attach.addImage", mime: "image/jpeg", dataBase64: PNG })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(await r.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: "@@@@" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
  });

  it("refuses images with a toast when the model has no image input", async () => {
    const r = await start();
    expect(await r.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: PNG })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect(r.ui).toContainEqual({ t: "toast", toast: { level: "warning", code: "noVision" } });
    expect(r.tray()).toEqual([]);
  });

  it("stores the image host-side and serves it by reference", async () => {
    const r = await start({ vision: true });
    const added = await r.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: PNG, name: "shot.png" });
    expect(added).toMatchObject({ ok: true });
    const chip = r.tray()[0];
    expect(chip).toMatchObject({ kind: "image", label: "shot.png", state: "on", inline: true });
    expect(JSON.stringify(r.session.snapshot())).not.toContain(PNG.slice(0, 32));
    const image = await r.intent({ kind: "image.get", id: chip?.image?.id ?? "" });
    expect(image).toEqual({ ok: true, data: { mime: "image/png", dataBase64: PNG } });
  });
});

describe("attach.set / attach.remove", () => {
  it("toggles and removes chips, and reports unknown ids", async () => {
    const r = await start();
    await r.intent({ kind: "attach.add", source: "file", path: "README.md" });
    const id = r.tray()[0]?.id as string;
    expect(await r.intent({ kind: "attach.set", id, state: "suggested" })).toEqual({ ok: true, data: null });
    expect(r.tray()[0]?.state).toBe("suggested");
    expect(await r.intent({ kind: "attach.remove", id })).toEqual({ ok: true, data: null });
    expect(r.tray()).toEqual([]);
    expect(await r.intent({ kind: "attach.set", id, state: "on" })).toMatchObject({ error: { code: "notFound" } });
    expect(await r.intent({ kind: "attach.remove", id })).toMatchObject({ error: { code: "notFound" } });
  });
});

describe("send with attachments", () => {
  const userMessageWith = (message: string, images: string[] = []): AgentMessage => ({
    role: "user",
    content: [
      { type: "text", text: message },
      ...images.map((data) => ({ type: "image", data, mimeType: "image/png" })),
    ],
    timestamp: Date.now(),
  });

  it("sends the expanded text and images, and the user row shows exactly that", async () => {
    const r = await start({ vision: true });
    r.ide.select(selectionOf(at("src/auth.ts"), 10, ["const t = 1;"]));
    await r.intent({ kind: "attach.add", source: "file", path: "README.md" });
    await r.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: PNG });
    const sent = await r.intent({ kind: "send", text: "check @README.md", delivery: "auto" });
    expect(sent).toEqual({ ok: true, data: { disposition: "started" } });

    const expected = "check @README.md\n\n@src/auth.ts#L10\n```typescript\nconst t = 1;\n```";
    const prompt = r.prompts().at(-1);
    expect(prompt).toEqual({ message: expected, images: [{ type: "image", data: PNG, mimeType: "image/png" }] });
    expect(r.tray()).toEqual([]);

    r.conn.emit(ev.agentStart(), ev.turnStart(), messageStart(userMessageWith(expected, [PNG])));
    await r.settle();
    const row = r.session
      .current()
      .rows.filter((row) => row.kind === "user")
      .at(-1) as UserRowVM;
    expect(row.text).toBe("check @README.md");
    expect(row.sentText).toBe(expected);
    expect(row.attachments.map((a) => `${a.kind}:${a.label}`)).toEqual([
      "selection:auth.ts:10",
      "file:README.md",
      "image:image.png",
    ]);
  });

  it("sends a command as typed and keeps the tray", async () => {
    const r = await start();
    await r.intent({ kind: "attach.add", source: "file", path: "README.md" });
    await r.intent({ kind: "send", text: "/review now", delivery: "auto" });
    expect(r.prompts().at(-1)).toEqual({ message: "/review now" });
    expect(r.tray()).toHaveLength(1);
    // Text that only looks like a command is a message: the tray goes with it.
    await r.intent({ kind: "send", text: "/src/x.ts is broken", delivery: "auto" });
    // (The first prompt started a run, so this one is a steer.)
    expect(r.prompts().at(-1)).toMatchObject({ message: "/src/x.ts is broken\n\n@README.md" });
    expect(r.tray()).toHaveLength(0);
  });

  it("keeps the tray when Pi does not accept the message", async () => {
    const r = await start({
      setup: (connection) =>
        connection.on("prompt", () => {
          throw new Error("model not ready");
        }),
    });
    await r.intent({ kind: "attach.add", source: "file", path: "README.md" });
    const sent = await r.intent({ kind: "send", text: "go", delivery: "auto" });
    expect(sent).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(r.prompts().at(-1)).toEqual({ message: "go\n\n@README.md" });
    expect(r.tray()).toHaveLength(1);
  });

  it("refuses to send images to a model without image input", async () => {
    const r = await start({ vision: true });
    await r.intent({ kind: "attach.addImage", mime: "image/png", dataBase64: PNG });
    r.conn.state.model = LOCAL_PI_MODEL;
    await r.intent({ kind: "model.set", provider: LOCAL_PI_MODEL.provider, id: LOCAL_PI_MODEL.id });
    const sent = await r.intent({ kind: "send", text: "what is it?", delivery: "auto" });
    expect(sent).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(r.ui).toContainEqual({ t: "toast", toast: { level: "warning", code: "noVision" } });
    expect(r.prompts()).toEqual([]);
    expect(r.tray()).toHaveLength(1);
  });

  it("sends plain text unchanged when nothing is attached", async () => {
    const r = await start();
    r.ide.activate({ abs: at("src/auth.ts") });
    expect(r.tray()[0]?.state).toBe("suggested");
    await r.intent({ kind: "send", text: "hello", delivery: "auto" });
    expect(r.prompts().at(-1)).toEqual({ message: "hello" });
    expect(r.tray()).toHaveLength(1);
  });
});
