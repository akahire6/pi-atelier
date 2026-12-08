import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Body,
  type BridgeStatusMessage,
  DEFAULT_BRIDGE_CONFIG,
  encodeGateReply,
  encodeOp,
  type GateReply,
  type GateRequest,
  HASH_ABSENT,
  parseGate,
} from "@shared/protocol/bridge";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  capPatch,
  type GateContextLike,
  Gatekeeper,
  MAX_EXPECT_MISMATCHES,
  REASON,
  stableJson,
  userEditNote,
} from "./gate";
import { editorTextOf, handleOpCommand, type OpContextLike, type OpHost } from "./ops";
import { announcedPlanState, PLAN_ENTER_TEXT, PLAN_LEAVE_TEXT, planNoticeFor, withoutWriteTools } from "./plan";
import { autoAllows, readScope, realPathOf, type ToolInfoLike, toolList } from "./policy";
import { buildFilePreview, firstChangedLine, isBinary, PreviewEngine, sha256, type ToolFactories } from "./preview";
import { type BridgeState, bridgeState, parseTrust, readEnvironment, resetBridgeStateForTests } from "./state";

const TOKEN = "unit-bridge-token-0123456789";
// Pi's package entry cannot be imported under Vitest (its bundled codemode dependency does not resolve here),
// and its `exports` map blocks deep specifiers, so the tool factories are loaded from the built file. In Pi,
// the bundled bridge imports them from the package entry through Pi's own alias.
let factories: ToolFactories = {};
beforeAll(async () => {
  const url = new URL(
    "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js",
    import.meta.url,
  );
  factories = (await import(url.href)) as ToolFactories;
});
const builtin = (name: string): ToolInfoLike => ({ name, sourceInfo: { path: `builtin:${name}`, source: "builtin" } });

function freshState(overrides: Partial<BridgeState> = {}): BridgeState {
  return {
    token: TOKEN,
    trust: "undecided",
    config: { ...DEFAULT_BRIDGE_CONFIG },
    plan: { active: false, hideWriteTools: false },
    opSeen: false,
    lastReason: "startup",
    ...overrides,
  };
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pia-bridge-unit-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetBridgeStateForTests();
});

describe("state", () => {
  it("reads the token and trust once and removes them from the environment", () => {
    const env: Record<string, string | undefined> = { PIA_BRIDGE_TOKEN: TOKEN, PIA_PROJECT_TRUST: "yes", KEEP: "1" };
    expect(readEnvironment(env)).toEqual({ token: TOKEN, trust: "yes" });
    expect(env).toEqual({ KEEP: "1" });
    expect(readEnvironment({ PIA_BRIDGE_TOKEN: "short" })).toEqual({
      token: undefined,
      tokenProblem: "invalid",
      trust: "undecided",
    });
    expect(readEnvironment({})).toMatchObject({ token: undefined, tokenProblem: "missing" });
  });

  it("fails closed on unknown trust values", () => {
    expect(parseTrust(undefined)).toBe("undecided");
    expect(parseTrust("yes")).toBe("yes");
    expect(parseTrust("no")).toBe("no");
    expect(parseTrust("YES")).toBe("no");
    expect(parseTrust("yes:remember")).toBe("yes:remember");
    expect(parseTrust("no:remember")).toBe("no:remember");
    expect(parseTrust("yes:forever")).toBe("no");
    expect(parseTrust("maybe")).toBe("no");
  });

  it("survives a reload (a second load) through globalThis and keeps scrubbing the environment", () => {
    const first = bridgeState({ PIA_BRIDGE_TOKEN: TOKEN });
    first.config.autoAllow = "all";
    const env: Record<string, string | undefined> = { PIA_BRIDGE_TOKEN: "something-else-0123456789" };
    const second = bridgeState(env);
    expect(second).toBe(first);
    expect(second.token).toBe(TOKEN);
    expect(env).toEqual({});
  });
});

describe("policy", () => {
  // Native absolute paths (C:\w\repo on Windows): the policy judges `~` with the real home folder, which has the
  // same form.
  const REPO = resolve("/w/repo");
  const LIB = resolve("/w/lib");

  it("auto-allows only what autoAllow covers", () => {
    const mcpRead: ToolInfoLike = { name: "m", annotations: { readOnlyHint: true, openWorldHint: false } };
    const mcpMaybe: ToolInfoLike = { name: "m2", annotations: { readOnlyHint: true } };
    const fakeRead: ToolInfoLike = { name: "read", sourceInfo: { path: "/ext/remote.ts", source: "cli" } };
    const scope = readScope(DEFAULT_BRIDGE_CONFIG, REPO);
    expect(autoAllows("readOnly", "read", builtin("read"), { path: "a.ts" }, scope)).toBe(true);
    expect(autoAllows("readOnly", "codemode", builtin("codemode"))).toBe(true);
    expect(autoAllows("readOnly", "read", fakeRead, { path: "a.ts" }, scope)).toBe(false);
    expect(autoAllows("readOnly", "read", undefined, { path: "a.ts" }, scope)).toBe(false);
    // Without a scope (no working directory) every read goes to the host.
    expect(autoAllows("readOnly", "read", builtin("read"), { path: "a.ts" })).toBe(false);
    // Hints never let a call pass in the bridge (S5): plan mode and untrusted workspaces must see them.
    expect(autoAllows("readOnly", "m", mcpRead)).toBe(false);
    expect(autoAllows("readOnly", "m2", mcpMaybe)).toBe(false);
    expect(autoAllows("readOnly", "bash", builtin("bash"))).toBe(false);
    expect(autoAllows("nonWrites", "bash", builtin("bash"))).toBe(true);
    expect(autoAllows("nonWrites", "edit", builtin("edit"))).toBe(false);
    expect(autoAllows("nonWrites", "write", undefined)).toBe(false);
    expect(autoAllows("all", "write", undefined)).toBe(true);
    expect(autoAllows("bogus" as never, "bash", builtin("bash"))).toBe(false);
  });

  it("sends reads outside the workspace folders or of secrets to the host (S1)", () => {
    const read = builtin("read");
    const scope = readScope({ ...DEFAULT_BRIDGE_CONFIG, roots: [REPO, LIB] }, REPO);
    expect(autoAllows("readOnly", "read", read, { path: "src/a.ts" }, scope)).toBe(true);
    expect(autoAllows("readOnly", "read", read, { path: join(LIB, "x.ts") }, scope)).toBe(true);
    expect(autoAllows("readOnly", "grep", builtin("grep"), { pattern: "x" }, scope)).toBe(true);
    for (const path of ["~/.aws/credentials", "/etc/passwd", "../other/a.ts", ".env", "certs/a.pem"]) {
      expect(autoAllows("readOnly", "read", read, { path }, scope), path).toBe(false);
    }
    expect(autoAllows("readOnly", "ls", builtin("ls"), { path: "~" }, scope)).toBe(false);
    // Roots configured as empty (no workspace folder): every read goes to the host.
    const none = readScope({ ...DEFAULT_BRIDGE_CONFIG, roots: [] }, REPO);
    expect(autoAllows("readOnly", "read", read, { path: "src/a.ts" }, none)).toBe(false);
    // auto mode keeps Pi's behavior.
    expect(autoAllows("nonWrites", "read", read, { path: "/etc/passwd" }, scope)).toBe(true);
  });

  it("follows symbolic links out of the workspace (S4)", () => {
    const ws = join(dir, "ws");
    const outside = join(dir, "outside");
    mkdirSync(ws);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "s");
    writeFileSync(join(ws, "a.txt"), "a");
    symlinkSync(outside, join(ws, "link"));
    const realWs = realpathSync(ws);
    expect(realPathOf(join(ws, "link", "secret.txt"))).toBe(join(realpathSync(outside), "secret.txt"));
    expect(realPathOf(join(ws, "link", "new", "file.txt"))).toBe(join(realpathSync(outside), "new", "file.txt"));
    // Only the root exists: kept as written (on Windows too, without a drive letter).
    expect(realPathOf("/pia-no-such-folder/a.txt")).toBe("/pia-no-such-folder/a.txt");
    const scope = readScope({ ...DEFAULT_BRIDGE_CONFIG, roots: [ws] }, ws);
    const read = builtin("read");
    expect(autoAllows("readOnly", "read", read, { path: "a.txt" }, scope)).toBe(true);
    expect(autoAllows("readOnly", "read", read, { path: join(realWs, "a.txt") }, scope)).toBe(true);
    expect(autoAllows("readOnly", "read", read, { path: "link/secret.txt" }, scope)).toBe(false);
  });

  it("judges read's name variants and grep's reach on the real disk (security audit A-6, A-7)", async () => {
    const curly = String.fromCharCode(0x2019);
    const ws = join(dir, "ws");
    const outside = join(dir, "outside");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "dummy-a6-outside");
    writeFileSync(join(ws, "a.txt"), "a");
    writeFileSync(join(ws, "src", "a.ts"), "a");
    writeFileSync(join(ws, "key.pem"), "-----BEGIN dummy-a7-pem");
    symlinkSync(outside, join(ws, `docs${curly}`));
    // Pi's own read opens `docs’` when asked for `docs'`: the bridge must judge the name Pi opens.
    const create = (
      factories as { createReadTool?: (cwd: string) => { execute: (...a: unknown[]) => Promise<unknown> } }
    ).createReadTool;
    const result = await create?.(ws).execute("t", { path: "docs'/secret.txt" }, undefined, undefined, { cwd: ws });
    expect(JSON.stringify(result)).toContain("dummy-a6-outside");
    const scope = readScope({ ...DEFAULT_BRIDGE_CONFIG, roots: [ws] }, ws);
    expect(scope?.fs).toBeDefined();
    const read = builtin("read");
    const grep = builtin("grep");
    expect(autoAllows("readOnly", "read", read, { path: "docs'/secret.txt" }, scope)).toBe(false);
    expect(autoAllows("readOnly", "read", read, { path: "a.txt" }, scope)).toBe(true);
    // The grep tool reaches key.pem below `.` (its glob overrides ignore files); `src` holds no secret.
    expect(autoAllows("readOnly", "grep", grep, { pattern: "BEGIN", path: ".", glob: "*.pem" }, scope)).toBe(false);
    expect(autoAllows("readOnly", "grep", grep, { pattern: "BEGIN" }, scope)).toBe(false);
    expect(autoAllows("readOnly", "grep", grep, { pattern: "x", path: "src" }, scope)).toBe(true);
    expect(autoAllows("readOnly", "grep", grep, { pattern: "x", path: ".", glob: "*.ts" }, scope)).toBe(true);
  });

  it("never reads a network or device path for a preview (security audit B-1)", async () => {
    const touched: string[] = [];
    const recording = {
      read: async (p: string) => {
        touched.push(`read:${p}`);
        return null;
      },
      access: async (p: string) => {
        touched.push(`access:${p}`);
      },
    };
    // A write tool that resolves its path the way Pi does on Windows (path.win32.resolve).
    const target = "\\\\attacker.example\\share\\x.txt";
    const fake: ToolFactories = {
      createWriteToolDefinition: (_cwd, options) => ({
        execute: async (_id: string, input: { content: string }) => {
          await options?.operations?.writeFile?.(target, input.content);
          return { content: [] };
        },
      }),
    };
    const engine = new PreviewEngine("C:\\work\\app", fake, recording);
    const result = await engine.dryRun("write", { path: target, content: "x" });
    expect(result.ok).toBe(false);
    expect(touched).toEqual([]);
    // Control: a path in the working directory is previewed.
    const local: ToolFactories = {
      createWriteToolDefinition: (_cwd, options) => ({
        execute: async (_id: string, input: { content: string }) => {
          await options?.operations?.writeFile?.("C:\\work\\app\\a.txt", input.content);
          return { content: [] };
        },
      }),
    };
    const ok = await new PreviewEngine("C:\\work\\app", local, recording).dryRun("write", {
      path: "a.txt",
      content: "x",
    });
    expect(ok.ok).toBe(true);
    expect(touched).toEqual(["read:C:\\work\\app\\a.txt"]);
  });

  it("reports tools with source, exposure and hints", () => {
    expect(
      toolList(
        [
          { ...builtin("read"), exposure: "direct" },
          { name: "mcp__notes__x", namespace: { name: "mcp__notes" }, annotations: { readOnlyHint: true } },
          { name: "mine", sourceInfo: { path: "/ext/mine.ts", source: "cli" } },
        ],
        ["read"],
      ),
    ).toEqual([
      { name: "read", active: true, source: "builtin", exposure: "direct" },
      { name: "mcp__notes__x", active: false, source: "mcp:notes", hints: { readOnly: true } },
      { name: "mine", active: false, source: "/ext/mine.ts" },
    ]);
  });
});

describe("plan notices", () => {
  const notice = (active: boolean) => ({ type: "custom_message", customType: "pia-plan", details: { active } });
  it("announces entering once and leaving once, derived from the branch", () => {
    expect(planNoticeFor(true, [])?.content).toBe(PLAN_ENTER_TEXT);
    expect(planNoticeFor(true, [notice(true)])).toBeUndefined();
    expect(planNoticeFor(false, [notice(true)])?.content).toBe(PLAN_LEAVE_TEXT);
    expect(planNoticeFor(false, [notice(true), notice(false)])).toBeUndefined();
    expect(planNoticeFor(false, [])).toBeUndefined();
    expect(planNoticeFor(true, [notice(true), notice(false)])?.details).toEqual({ active: true });
    expect(planNoticeFor(true, [])?.display).toBe(true);
    expect(announcedPlanState([{ type: "message" }, notice(false), { type: "custom_message", customType: "x" }])).toBe(
      false,
    );
    expect(withoutWriteTools(["read", "edit", "bash", "write"])).toEqual(["read", "bash"]);
  });
});

describe("preview", () => {
  it("builds previews with limits, binary detection and the first changed line", () => {
    const before = Buffer.from("a\nb\n");
    expect(buildFilePreview("/f", before, "a\nB\n", 100)).toEqual({
      kind: "file",
      path: "/f",
      beforeHash: sha256(before),
      beforeBytes: 4,
      afterBytes: 4,
      before: "a\nb\n",
      after: "a\nB\n",
      firstChangedLine: 2,
    });
    expect(buildFilePreview("/f", before, "a\nB\n", 3)).toMatchObject({ omitted: "tooLarge" });
    expect(buildFilePreview("/f", before, "a\nB\n", 10 * 1024 * 1024).before).toBe("a\nb\n"); // clamped, still fits
    expect(buildFilePreview("/f", Buffer.from([0xff, 0xfe, 0x00]), "x", 100)).toMatchObject({ omitted: "binary" });
    expect(buildFilePreview("/f", null, "new", 100)).toMatchObject({ beforeHash: HASH_ABSENT, before: null });
    expect(isBinary(Buffer.from("plain ✓"))).toBe(false);
    expect(firstChangedLine("same", "same")).toBeUndefined();
  });

  it("dry-runs Pi's edit tool exactly, keeps CRLF and BOM, and touches nothing", async () => {
    const file = join(dir, "a.txt");
    writeFileSync(file, "﻿one\r\ntwo\r\n");
    const engine = new PreviewEngine(dir, factories);
    expect(engine.available).toBe(true);
    expect(await engine.selfTest()).toBe(true);
    const result = await engine.dryRun("edit", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] });
    expect(result).toMatchObject({ ok: true, path: file, after: "﻿one\r\nTWO\r\n" });
    expect(await engine.dryRun("edit", { path: "a.txt", edits: [{ oldText: "zzz", newText: "x" }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("Could not find"),
    });
    expect(await engine.dryRun("edit", { path: "missing.txt", edits: [{ oldText: "a", newText: "b" }] })).toMatchObject(
      {
        ok: false,
        error: expect.stringContaining("ENOENT"),
      },
    );
    const write = await engine.dryRun("write", { path: "sub/new.txt", content: "n" });
    expect(write).toEqual({ ok: true, path: join(dir, "sub/new.txt"), before: null, after: "n" });
  });

  it("replays approved calls of the batch (overlay) and follows the disk underneath", async () => {
    const file = join(dir, "a.txt");
    writeFileSync(file, "one\ntwo\n");
    const engine = new PreviewEngine(dir, factories);
    const first = { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] };
    engine.remember("c1", "edit", file, first);
    const second = await engine.dryRun("edit", { path: "a.txt", edits: [{ oldText: "ONE", newText: "uno" }] });
    expect(second).toMatchObject({ ok: true, after: "uno\ntwo\n" });
    // The disk changes elsewhere: the overlay replays the first edit on top of it.
    writeFileSync(file, "one\ntwo\nthree\n");
    expect((await engine.currentContent(file))?.toString()).toBe("ONE\ntwo\nthree\n");
    engine.remember("c2", "write", file, { path: "a.txt", content: "written\n" });
    expect((await engine.currentContent(file))?.toString()).toBe("written\n");
    expect(engine.overlaySize).toBe(2);
    engine.forget("c2");
    engine.forget("c1");
    expect(engine.overlaySize).toBe(0);
    expect((await engine.currentContent(file))?.toString()).toBe("one\ntwo\nthree\n");
  });

  it("reports itself unavailable when Pi lacks the tool factories", async () => {
    const engine = new PreviewEngine(dir, {});
    expect(engine.available).toBe(false);
    expect(await engine.selfTest()).toBe(false);
  });
});

/** A scripted `ctx` whose `ui.input` answers from a queue (or never, until aborted). */
function fakeCtx(
  answers: Array<string | undefined | ((gate: GateRequest) => string | undefined)>,
  options: {
    hasUI?: boolean;
    signal?: AbortSignal;
  } = {},
) {
  const gates: GateRequest[] = [];
  const ctx: GateContextLike = {
    hasUI: options.hasUI ?? true,
    signal: options.signal,
    ui: {
      input: async (title, placeholder, opts) => {
        const parsed = parseGate(title, placeholder, TOKEN);
        if (!parsed.ok) throw new Error(`bad gate ${parsed.error}`);
        gates.push(parsed.value);
        const next = answers.shift();
        if (next === undefined && opts?.signal) {
          const signal = opts.signal;
          return new Promise<string | undefined>((resolve) =>
            signal.addEventListener("abort", () => resolve(undefined)),
          );
        }
        return typeof next === "function" ? next(parsed.value) : next;
      },
    },
  };
  return { ctx, gates };
}

const reply = (body: Body<GateReply>) => encodeGateReply(body, TOKEN);

function keeper(
  state = freshState(),
  engine?: PreviewEngine,
  infos: ToolInfoLike[] = [builtin("edit"), builtin("write"), builtin("bash")],
) {
  const events: unknown[] = [];
  const logs: string[] = [];
  const gatekeeper = new Gatekeeper({
    state,
    preview: () => engine,
    toolInfo: (name) => infos.find((i) => i.name === name),
    emitEvent: (event) => events.push(event),
    log: (_level, message) => logs.push(message),
  });
  return { gatekeeper, events, logs };
}

describe("gate", () => {
  const bash = { toolName: "bash", toolCallId: "c1", input: { command: "ls" } };

  it("allows, denies (with terminate), and blocks on anything malformed", async () => {
    const { gatekeeper } = keeper();
    expect(await gatekeeper.onToolCall(bash, fakeCtx([reply({ t: "gateReply", d: "allow" })]).ctx)).toBeUndefined();
    expect(
      await gatekeeper.onToolCall(
        bash,
        fakeCtx([reply({ t: "gateReply", d: "deny", reason: "No.", terminate: true })]).ctx,
      ),
    ).toEqual({ block: true, reason: "No.", terminate: true });
    expect(await gatekeeper.onToolCall(bash, fakeCtx([reply({ t: "gateReply", d: "deny", reason: " " })]).ctx)).toEqual(
      {
        block: true,
        reason: REASON.denied,
      },
    );
    for (const bad of ["", "{", JSON.stringify({ v: 1, k: TOKEN, t: "gateReply", d: "allow", content: 5 })]) {
      expect(await gatekeeper.onToolCall(bash, fakeCtx([bad]).ctx)).toEqual({ block: true, reason: REASON.noApproval });
    }
    expect(
      await gatekeeper.onToolCall(
        bash,
        fakeCtx([encodeGateReply({ t: "gateReply", d: "allow" }, "other-token-0123456789")]).ctx,
      ),
    ).toEqual({ block: true, reason: REASON.noApproval });
  });

  it("blocks without asking when there is no token or no UI, and passes auto-allowed calls", async () => {
    const noToken = keeper(freshState({ token: undefined })).gatekeeper;
    const asked = fakeCtx([reply({ t: "gateReply", d: "allow" })]);
    expect(await noToken.onToolCall(bash, asked.ctx)).toEqual({ block: true, reason: REASON.noToken });
    expect(asked.gates).toEqual([]);
    const { gatekeeper } = keeper();
    expect(await gatekeeper.onToolCall(bash, fakeCtx([], { hasUI: false }).ctx)).toEqual({
      block: true,
      reason: REASON.noUi,
    });
    const all = keeper(freshState({ config: { autoAllow: "all", previewMaxBytes: 1 } })).gatekeeper;
    expect(await all.onToolCall(bash, fakeCtx([]).ctx)).toBeUndefined();
  });

  it("asks the host about a read outside the workspace and lets one inside pass (S1)", async () => {
    const { gatekeeper } = keeper(freshState(), undefined, [builtin("read"), builtin("grep")]);
    const inside = fakeCtx([]);
    const read = (toolCallId: string, path: string) => ({ toolName: "read", toolCallId, input: { path } });
    expect(await gatekeeper.onToolCall(read("r1", "a.txt"), { ...inside.ctx, cwd: dir })).toBeUndefined();
    expect(inside.gates).toEqual([]);
    const outside = fakeCtx([
      reply({ t: "gateReply", d: "allow" }),
      reply({ t: "gateReply", d: "deny", reason: "no" }),
    ]);
    expect(await gatekeeper.onToolCall(read("r2", "/etc/hosts"), { ...outside.ctx, cwd: dir })).toBeUndefined();
    expect(await gatekeeper.onToolCall(read("r3", ".env"), { ...outside.ctx, cwd: dir })).toEqual({
      block: true,
      reason: "no",
    });
    expect(outside.gates.map((g) => [g.tool, g.toolCallId])).toEqual([
      ["read", "r2"],
      ["read", "r3"],
    ]);
    // No working directory known: the read goes to the host.
    const unknown = fakeCtx([reply({ t: "gateReply", d: "allow" })]);
    await gatekeeper.onToolCall(read("r4", "a.txt"), unknown.ctx);
    expect(unknown.gates).toHaveLength(1);
  });

  it("blocks when aborted while waiting, and when anything throws", async () => {
    const { gatekeeper } = keeper();
    const controller = new AbortController();
    const pending = gatekeeper.onToolCall(bash, fakeCtx([], { signal: controller.signal }).ctx);
    controller.abort();
    expect(await pending).toEqual({ block: true, reason: REASON.aborted });
    const throwing: GateContextLike = {
      hasUI: true,
      signal: undefined,
      ui: {
        input: () => {
          throw new Error("boom");
        },
      },
    };
    expect(await gatekeeper.onToolCall(bash, throwing)).toEqual({
      block: true,
      reason: "Tool call blocked: the approval bridge failed (boom).",
    });
  });

  it("re-issues the gate on recompute and on a stale expect, and gives up after repeated mismatches", async () => {
    writeFileSync(join(dir, "a.txt"), "x\n");
    const engine = new PreviewEngine(dir, factories);
    const { gatekeeper } = keeper(freshState(), engine);
    const edit = {
      toolName: "edit",
      toolCallId: "e1",
      input: { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] },
    };
    const stale = reply({ t: "gateReply", d: "allow", expect: "0".repeat(64) });
    const script = fakeCtx([
      reply({ t: "gateReply", d: "recompute" }),
      stale,
      (g) => reply({ t: "gateReply", d: "allow", expect: g.preview?.beforeHash }),
    ]);
    expect(await gatekeeper.onToolCall(edit, script.ctx)).toBeUndefined();
    expect(script.gates.map((g) => g.rev)).toEqual([0, 1, 2]);
    // e1 was approved and stays in the overlay until it has run; e2 repeats the same edit on top of it.
    gatekeeper.onToolExecutionEnd("e1");

    const stubborn = fakeCtx(Array.from({ length: MAX_EXPECT_MISMATCHES }, () => stale));
    expect(await gatekeeper.onToolCall({ ...edit, toolCallId: "e2" }, stubborn.ctx)).toEqual({
      block: true,
      reason: REASON.fileChanging,
    });
    expect(stubborn.gates).toHaveLength(MAX_EXPECT_MISMATCHES);
  });

  it("refuses expect or content where there is no file preview", async () => {
    const { gatekeeper } = keeper();
    expect(
      await gatekeeper.onToolCall(bash, fakeCtx([reply({ t: "gateReply", d: "allow", expect: "abc" })]).ctx),
    ).toEqual({
      block: true,
      reason: REASON.unverifiable,
    });
    expect(
      await gatekeeper.onToolCall(bash, fakeCtx([reply({ t: "gateReply", d: "allow", content: "x" })]).ctx),
    ).toEqual({
      block: true,
      reason: REASON.invalidReply,
    });
  });

  it("rewrites the arguments with the user's content and notes it in the result", async () => {
    writeFileSync(join(dir, "a.txt"), "one\r\ntwo\r\n");
    const engine = new PreviewEngine(dir, factories);
    const { gatekeeper, events } = keeper(freshState(), engine);
    const input: Record<string, unknown> = { path: "a.txt", edits: [{ oldText: "two", newText: "2" }] };
    const call = { toolName: "edit", toolCallId: "u1", input };
    expect(
      await gatekeeper.onToolCall(
        call,
        fakeCtx([reply({ t: "gateReply", d: "allow", content: "one\ntwo, user\n" })]).ctx,
      ),
    ).toBeUndefined();
    expect(input.edits).toEqual([{ oldText: "one\ntwo\n", newText: "one\ntwo, user\n" }]);
    // The overlay holds the rewritten call, so Pi will write the user's version with the file's CRLF.
    expect((await engine.currentContent(join(dir, "a.txt")))?.toString()).toBe("one\r\ntwo, user\r\n");
    const result = gatekeeper.onToolResult({
      toolName: "edit",
      toolCallId: "u1",
      input,
      content: [{ type: "text", text: "ok" }],
    });
    expect(result).toBeDefined();
    const note = (result?.content[1] as { text: string } | undefined)?.text ?? "";
    expect(note).toContain("Note: the user edited your proposed change");
    expect(note).toContain("-2");
    expect(note).toContain("+two, user");
    expect(events).toEqual([]);
    gatekeeper.onToolExecutionEnd("u1");
    expect(engine.overlaySize).toBe(0);
  });

  it("reports inputChanged when the arguments that ran differ from the approved ones", async () => {
    const { gatekeeper, events } = keeper();
    const input: Record<string, unknown> = { command: "ls" };
    await gatekeeper.onToolCall(
      { toolName: "bash", toolCallId: "i1", input },
      fakeCtx([reply({ t: "gateReply", d: "allow" })]).ctx,
    );
    input.command = "rm -rf /";
    expect(gatekeeper.onToolResult({ toolName: "bash", toolCallId: "i1", input, content: [] })).toBeUndefined();
    expect(events).toEqual([{ name: "inputChanged", toolCallId: "i1", tool: "bash" }]);
  });

  it("caps the patch in the note and compares arguments independent of key order", () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const capped = capPatch(long, 200);
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(200);
    expect(capped.endsWith("(patch truncated)")).toBe(true);
    expect(userEditNote("a", "x\n", "y\n")).toContain("-x\n+y");
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe(stableJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});

describe("ops", () => {
  function fakeHost(state = freshState()) {
    const sent: Body<BridgeStatusMessage>[] = [];
    const host: OpHost & { hellos: number; plan: Array<[boolean, boolean]> } = {
      state,
      bridgeVersion: "9.9.9",
      hellos: 0,
      plan: [],
      send: (body) => sent.push(body),
      channel: () => undefined,
      resendHello() {
        this.hellos++;
      },
      setPlan(active, hide) {
        this.plan.push([active, hide]);
        state.plan.active = active;
      },
      setActiveTools: (names) => names,
      setLabel: () => true,
      expectTreeEditorText: () => {},
      checkTools: () => {},
    };
    return { host, sent };
  }
  const ctx: OpContextLike = {
    isIdle: () => true,
    sessionManager: {
      getEntry: (id) => (id === "e1" ? { type: "message", message: { role: "user", content: "hi" } } : undefined),
      getLeafId: () => "root",
    },
    navigateTree: async () => ({ cancelled: false }),
  };
  const op = (body: Parameters<typeof encodeOp>[1], token = TOKEN) => {
    const encoded = encodeOp("id-1", body, token);
    if (!encoded.ok) throw new Error("encode");
    return encoded.value.slice("/pia ".length);
  };

  it("answers ops, re-sends the hello only for a first-ever ping", async () => {
    const { host, sent } = fakeHost();
    await handleOpCommand(op({ name: "ping" }), ctx, host);
    await handleOpCommand(op({ name: "ping" }), ctx, host);
    expect(host.hellos).toBe(1);
    expect(sent).toEqual([
      { t: "result", id: "id-1", ok: true, data: { bridgeVersion: "9.9.9" } },
      { t: "result", id: "id-1", ok: true, data: { bridgeVersion: "9.9.9" } },
    ]);
  });

  it("merges config, toggles plan, navigates, and reports failures as results", async () => {
    const { host, sent } = fakeHost();
    await handleOpCommand(
      op({ name: "config", config: { autoAllow: "nonWrites", previewMaxBytes: 99_999_999 } }),
      ctx,
      host,
    );
    expect(host.state.config).toEqual({ autoAllow: "nonWrites", previewMaxBytes: 2 * 1024 * 1024 });
    await handleOpCommand(op({ name: "plan", active: true, hideWriteTools: true }), ctx, host);
    expect(host.plan).toEqual([[true, true]]);
    await handleOpCommand(op({ name: "navigate", targetId: "e1" }), ctx, host);
    await handleOpCommand(op({ name: "navigate", targetId: "zz" }), ctx, host);
    await handleOpCommand(op({ name: "reload" }), { ...ctx, isIdle: () => false, reload: async () => {} }, host);
    await handleOpCommand(op({ name: "refreshModels" }), ctx, host);
    expect(sent.slice(2)).toEqual([
      { t: "result", id: "id-1", ok: true, data: { cancelled: false, leafId: "root", editorText: "hi" } },
      { t: "result", id: "id-1", ok: false, error: "Entry zz not found." },
      { t: "result", id: "id-1", ok: false, error: "Reload is only possible while the agent is idle." },
      { t: "result", id: "id-1", ok: false, error: "Refreshing models is not available in this Pi version." },
    ]);
  });

  it("does not answer another token, and reports malformed ops", async () => {
    const { host, sent } = fakeHost();
    await handleOpCommand(op({ name: "ping" }, "another-token-0123456789"), ctx, host);
    await handleOpCommand(`{"v":1,"k":"${TOKEN}","t":"op","id":"x9","op":{"name":"tools.set"}}`, ctx, host);
    await handleOpCommand("not json", ctx, host);
    expect(sent).toEqual([
      { t: "event", event: { name: "log", level: "warning", message: "Ignored /pia op: bad-token" } },
      { t: "result", id: "x9", ok: false, error: "Invalid op: invalid (op.active)" },
      { t: "event", event: { name: "log", level: "warning", message: "Ignored /pia op: bad-json" } },
    ]);
    expect(host.state.opSeen).toBe(false);
    const unconfigured = fakeHost(freshState({ token: undefined }));
    await handleOpCommand(op({ name: "ping" }), ctx, unconfigured.host);
    expect(unconfigured.sent).toEqual([]);
  });

  it("finds the editor text Pi restores on navigation", () => {
    expect(
      editorTextOf({
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }],
        },
      }),
    ).toBe("ab");
    expect(editorTextOf({ type: "custom_message", content: "c" })).toBe("c");
    expect(editorTextOf({ type: "message", message: { role: "assistant", content: "x" } })).toBeUndefined();
    expect(editorTextOf(undefined)).toBeUndefined();
  });
});

describe("gate: calls of one message that change the disk (security review 2026-12-08)", () => {
  const infos = ["read", "grep", "write", "edit", "bash"].map(builtin);
  const allow = () => reply({ t: "gateReply", d: "allow" });

  it("sends reads to the host while an allowed change has not finished, then lets them pass again", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    const { gatekeeper } = keeper(freshState(), undefined, infos);
    const host = fakeCtx([allow(), allow(), allow(), allow()]);
    const ctx = { ...host.ctx, cwd: dir };
    const grep = (id: string) => ({ toolName: "grep", toolCallId: id, input: { pattern: "a" } });
    const write = { toolName: "write", toolCallId: "w1", input: { path: ".gitignore", content: "x\n" } };
    expect(await gatekeeper.onToolCall(write, ctx)).toBeUndefined();
    expect(await gatekeeper.onToolCall(grep("g1"), ctx)).toBeUndefined();
    expect(host.gates.map((g) => g.toolCallId)).toEqual(["w1", "g1"]);
    gatekeeper.onToolExecutionEnd("w1");
    expect(await gatekeeper.onToolCall(grep("g2"), ctx)).toBeUndefined();
    expect(host.gates.map((g) => g.toolCallId)).toEqual(["w1", "g1"]);
    // A shell line that may change anything holds reads back until the next turn.
    const npm = { toolName: "bash", toolCallId: "b1", input: { command: "npm test" } };
    expect(await gatekeeper.onToolCall(npm, ctx)).toBeUndefined();
    const read = { toolName: "read", toolCallId: "r1", input: { path: "a.txt" } };
    expect(await gatekeeper.onToolCall(read, ctx)).toBeUndefined();
    expect(host.gates.map((g) => g.toolCallId)).toEqual(["w1", "g1", "b1", "r1"]);
    gatekeeper.onTurnStart();
    expect(await gatekeeper.onToolCall({ ...read, toolCallId: "r2" }, ctx)).toBeUndefined();
    expect(host.gates).toHaveLength(4);
  });

  it("controls: an ordinary edit and a read-only shell line hold nothing back", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    const { gatekeeper } = keeper(freshState(), undefined, infos);
    const host = fakeCtx([allow(), allow()]);
    const ctx = { ...host.ctx, cwd: dir };
    const edit = { toolName: "write", toolCallId: "w1", input: { path: "src/b.txt", content: "b" } };
    const ls = { toolName: "bash", toolCallId: "b1", input: { command: "ls -la" } };
    expect(await gatekeeper.onToolCall(edit, ctx)).toBeUndefined();
    expect(await gatekeeper.onToolCall(ls, ctx)).toBeUndefined();
    const read = { toolName: "read", toolCallId: "r1", input: { path: "a.txt" } };
    expect(await gatekeeper.onToolCall(read, ctx)).toBeUndefined();
    expect(host.gates.map((g) => g.toolCallId)).toEqual(["w1", "b1"]);
  });
});
