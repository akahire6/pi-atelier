import { describe, expect, it } from "vitest";
import {
  type Body,
  BRIDGE_COMMAND,
  BRIDGE_COMMAND_PREFIX,
  BRIDGE_DIALOG_MARKER,
  BRIDGE_ENV,
  BRIDGE_LIMITS,
  BRIDGE_STATUS_KEY,
  BRIDGE_VERSION,
  type BridgeHello,
  type BridgeOp,
  DEFAULT_BRIDGE_CONFIG,
  encodeGate,
  encodeGateReply,
  encodeOp,
  encodeStatus,
  formatGateTitle,
  type GateRequest,
  gateSummary,
  HASH_ABSENT,
  isBridgeDialog,
  isBridgeStatus,
  isValidToken,
  mergeBridgeConfig,
  parseGate,
  parseGateReply,
  parseOp,
  parseStatus,
  utf8Bytes,
} from "./bridge";

const TOKEN = "t0ken_ABCDEF-0123456789";
const OTHER = "another_token_0123456789";
// Built from the code point so that no raw line separator ever sits in this source file.
const LS = String.fromCharCode(0x2028);

const helloBody: Body<BridgeHello> = {
  t: "hello",
  bridgeVersion: "0.1.0",
  piVersion: "1.0.2",
  reason: "startup",
  sessionId: "8f3c1a52-0000-4000-8000-000000000000",
  cwd: "/work/プロジェクト",
  trusted: true,
  caps: ["dryRunEdit", "navigateTree", "reload"],
  tools: [
    { name: "read", active: true, source: "builtin", hints: { readOnly: true } },
    { name: "mcp__github__create_issue", active: false, exposure: "codemode", hints: { openWorld: true } },
  ],
  config: DEFAULT_BRIDGE_CONFIG,
};

const gateBody: Body<GateRequest> = {
  t: "gate",
  toolCallId: "call_1",
  tool: "edit",
  input: { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
  rev: 0,
  preview: {
    kind: "file",
    path: "/work/src/a.ts",
    beforeHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    before: "a\n",
    after: "b\n",
    firstChangedLine: 1,
  },
};

describe("constants", () => {
  it("derives every name from the bridge prefix", () => {
    expect(BRIDGE_VERSION).toBe(1);
    expect(BRIDGE_COMMAND).toBe("pia");
    expect(BRIDGE_STATUS_KEY).toBe("pia");
    expect(BRIDGE_DIALOG_MARKER).toBe("[pia1]");
    expect(BRIDGE_COMMAND_PREFIX).toBe("/pia ");
    expect(BRIDGE_ENV.token).toBe("PIA_BRIDGE_TOKEN");
    expect(BRIDGE_ENV.projectTrust).toBe("PIA_PROJECT_TRUST");
  });
});

describe("isValidToken", () => {
  it("accepts url-safe tokens of sufficient length only", () => {
    expect(isValidToken(TOKEN)).toBe(true);
    expect(isValidToken("short")).toBe(false);
    expect(isValidToken(`has space ${TOKEN}`)).toBe(false);
    expect(isValidToken(`quote"${TOKEN}`)).toBe(false);
    expect(isValidToken(undefined)).toBe(false);
  });
});

describe("status messages", () => {
  it("round-trips a hello", () => {
    const parsed = parseStatus(encodeStatus(helloBody, TOKEN), TOKEN);
    expect(parsed).toEqual({ ok: true, value: { v: 1, k: TOKEN, ...helloBody } });
  });

  it("round-trips results and events", () => {
    const ok = parseStatus(
      encodeStatus({ t: "result", id: "op-1", ok: true, data: { cancelled: false } }, TOKEN),
      TOKEN,
    );
    expect(ok.ok && ok.value.t === "result" && ok.value.ok).toBe(true);

    const err = parseStatus(encodeStatus({ t: "result", id: "op-2", ok: false, error: "not idle" }, TOKEN), TOKEN);
    expect(err).toMatchObject({ ok: true, value: { t: "result", id: "op-2", ok: false, error: "not idle" } });

    const event = parseStatus(
      encodeStatus({ t: "event", event: { name: "tree", leafId: null, editorText: "元のプロンプト" } }, TOKEN),
      TOKEN,
    );
    expect(event).toMatchObject({ ok: true, value: { t: "event", event: { name: "tree", leafId: null } } });
  });

  it("rejects a wrong token", () => {
    expect(parseStatus(encodeStatus(helloBody, OTHER), TOKEN)).toEqual({ ok: false, error: "bad-token" });
  });

  it("rejects when the expected token itself is unusable", () => {
    expect(parseStatus(encodeStatus(helloBody, ""), "")).toMatchObject({ ok: false, error: "bad-token" });
  });

  it("rejects another protocol version", () => {
    const text = JSON.stringify({ ...helloBody, v: 2, k: TOKEN });
    expect(parseStatus(text, TOKEN)).toMatchObject({ ok: false, error: "bad-version" });
  });

  it("rejects text that is not JSON, not an object, or empty", () => {
    expect(parseStatus("plain status text", TOKEN)).toEqual({ ok: false, error: "bad-json" });
    expect(parseStatus("[1,2]", TOKEN)).toMatchObject({ ok: false, error: "invalid" });
    expect(parseStatus(undefined, TOKEN)).toMatchObject({ ok: false, error: "invalid" });
    expect(parseStatus("", TOKEN)).toMatchObject({ ok: false, error: "invalid" });
  });

  it("names the field that is wrong", () => {
    const bad = JSON.stringify({ v: 1, k: TOKEN, ...helloBody, trusted: "yes" });
    expect(parseStatus(bad, TOKEN)).toEqual({ ok: false, error: "invalid", detail: "trusted" });

    const badTools = JSON.stringify({ v: 1, k: TOKEN, ...helloBody, tools: [{ name: "read" }] });
    expect(parseStatus(badTools, TOKEN)).toEqual({ ok: false, error: "invalid", detail: "tools" });

    const badConfig = JSON.stringify({ v: 1, k: TOKEN, ...helloBody, config: { autoAllow: "everything" } });
    expect(parseStatus(badConfig, TOKEN)).toEqual({ ok: false, error: "invalid", detail: "config" });
  });

  it("rejects unknown message kinds and unknown event names", () => {
    expect(parseStatus(JSON.stringify({ v: 1, k: TOKEN, t: "gate" }), TOKEN)).toMatchObject({
      ok: false,
      error: "invalid",
    });
    const unknownEvent = JSON.stringify({ v: 1, k: TOKEN, t: "event", event: { name: "teleport" } });
    expect(parseStatus(unknownEvent, TOKEN)).toMatchObject({ ok: false, error: "invalid" });
  });

  it("recognizes bridge status records by key", () => {
    expect(isBridgeStatus({ method: "setStatus", statusKey: "pia" })).toBe(true);
    expect(isBridgeStatus({ method: "setStatus", statusKey: "plan-mode" })).toBe(false);
    expect(isBridgeStatus({ method: "notify", statusKey: "pia" })).toBe(false);
  });
});

describe("gate title", () => {
  it("is the marker, the tool and a one-line summary", () => {
    expect(formatGateTitle("edit", "src/a.ts")).toBe("[pia1] edit src/a.ts");
    expect(formatGateTitle("bash")).toBe("[pia1] bash");
  });

  it("flattens newlines and control characters and truncates", () => {
    const title = formatGateTitle("bash", `echo a\n\trm -rf /tmp/x${LS}${"y".repeat(500)}`);
    expect(title).not.toMatch(/[\n\t]/);
    expect(title).not.toContain(LS);
    expect(title.startsWith("[pia1] bash echo a rm -rf /tmp/x ")).toBe(true);
    expect(Array.from(title).length).toBeLessThanOrEqual("[pia1] bash ".length + BRIDGE_LIMITS.titleSummaryChars);
    expect(title.endsWith("…")).toBe(true);
  });

  it("summarizes common tools", () => {
    expect(gateSummary("bash", { command: "npm test" })).toBe("npm test");
    expect(gateSummary("write", { path: "docs/日本語.md", content: "x" })).toBe("docs/日本語.md");
    expect(gateSummary("web_fetch", { url: "https://example.com/a" })).toBe("https://example.com/a");
    expect(gateSummary("mcp__x__y", { id: 3 })).toBe("");
    expect(gateSummary("bash", null)).toBe("");
  });

  it("tells bridge dialogs from other extensions' dialogs", () => {
    expect(isBridgeDialog({ method: "input", title: "[pia1] edit src/a.ts" })).toBe(true);
    expect(isBridgeDialog({ method: "input", title: "Enter a value" })).toBe(false);
    expect(isBridgeDialog({ method: "select", title: "[pia1] edit src/a.ts" })).toBe(false);
    expect(isBridgeDialog({ method: "input" })).toBe(false);
  });
});

describe("gate request", () => {
  it("round-trips with a file preview and keeps the payload out of the title", () => {
    const { title, placeholder } = encodeGate(gateBody, TOKEN);
    expect(title).toBe("[pia1] edit src/a.ts");
    expect(title).not.toContain(TOKEN);
    expect(parseGate(title, placeholder, TOKEN)).toEqual({ ok: true, value: { v: 1, k: TOKEN, ...gateBody } });
  });

  it("round-trips a nested call for a new file with omitted content", () => {
    const body: Body<GateRequest> = {
      t: "gate",
      toolCallId: "call_9/2",
      parentToolCallId: "call_9",
      tool: "write",
      input: { path: "big.bin", content: "…" },
      rev: 3,
      hints: { destructive: true },
      preview: {
        kind: "file",
        path: "/w/big.bin",
        beforeHash: HASH_ABSENT,
        omitted: "tooLarge",
        afterBytes: 9_000_000,
      },
    };
    const { title, placeholder } = encodeGate(body, TOKEN);
    const parsed = parseGate(title, placeholder, TOKEN);
    expect(parsed).toMatchObject({ ok: true, value: { parentToolCallId: "call_9", rev: 3 } });
  });

  it("accepts a new-file preview where before is null", () => {
    const body: Body<GateRequest> = {
      ...gateBody,
      preview: { kind: "file", path: "/w/new.ts", beforeHash: HASH_ABSENT, before: null, after: "x\n" },
    };
    const { title, placeholder } = encodeGate(body, TOKEN);
    expect(parseGate(title, placeholder, TOKEN).ok).toBe(true);
  });

  it("is not a bridge message without the marker", () => {
    const { placeholder } = encodeGate(gateBody, TOKEN);
    expect(parseGate("Enter a value", placeholder, TOKEN)).toEqual({ ok: false, error: "not-bridge" });
  });

  it("rejects a forged dialog that has the marker but not the token", () => {
    const forged = encodeGate(gateBody, OTHER);
    expect(parseGate(forged.title, forged.placeholder, TOKEN)).toEqual({ ok: false, error: "bad-token" });
    expect(parseGate("[pia1] edit x", "type something…", TOKEN)).toEqual({ ok: false, error: "bad-json" });
    expect(parseGate("[pia1] edit x", undefined, TOKEN)).toMatchObject({ ok: false, error: "invalid" });
  });

  it("validates the body", () => {
    const { title } = encodeGate(gateBody, TOKEN);
    const withBody = (patch: object) => JSON.stringify({ v: 1, k: TOKEN, ...gateBody, ...patch });
    expect(parseGate(title, withBody({ toolCallId: "" }), TOKEN)).toEqual({
      ok: false,
      error: "invalid",
      detail: "toolCallId",
    });
    expect(parseGate(title, withBody({ rev: -1 }), TOKEN)).toEqual({ ok: false, error: "invalid", detail: "rev" });
    expect(parseGate(title, withBody({ preview: { kind: "file", path: "/a", beforeHash: "h" } }), TOKEN)).toEqual({
      ok: false,
      error: "invalid",
      detail: "preview content missing",
    });
    expect(parseGate(title, withBody({ preview: { kind: "image" } }), TOKEN)).toMatchObject({
      ok: false,
      error: "invalid",
      detail: "preview.kind",
    });
    const noInput = JSON.stringify({ v: 1, k: TOKEN, t: "gate", toolCallId: "c", tool: "bash", rev: 0 });
    expect(parseGate(title, noInput, TOKEN)).toEqual({ ok: false, error: "invalid", detail: "input" });
  });
});

describe("gate reply", () => {
  it("round-trips allow, deny and recompute", () => {
    const allow = parseGateReply(encodeGateReply({ t: "gateReply", d: "allow", expect: HASH_ABSENT }, TOKEN), TOKEN);
    expect(allow).toEqual({ ok: true, value: { v: 1, k: TOKEN, t: "gateReply", d: "allow", expect: HASH_ABSENT } });

    const edited = parseGateReply(
      encodeGateReply({ t: "gateReply", d: "allow", content: `最終内容\n${LS}end` }, TOKEN),
      TOKEN,
    );
    expect(edited).toMatchObject({ ok: true, value: { d: "allow", content: `最終内容\n${LS}end` } });

    const deny = parseGateReply(
      encodeGateReply(
        {
          t: "gateReply",
          d: "deny",
          reason: "The user rejected this edit. User feedback: keep it sync",
          terminate: true,
        },
        TOKEN,
      ),
      TOKEN,
    );
    expect(deny).toMatchObject({ ok: true, value: { d: "deny", terminate: true } });

    const recompute = parseGateReply(encodeGateReply({ t: "gateReply", d: "recompute" }, TOKEN), TOKEN);
    expect(recompute).toMatchObject({ ok: true, value: { d: "recompute" } });
  });

  it("fails closed: a cancelled, empty, forged or malformed reply is never an allow", () => {
    const failures = [
      parseGateReply(undefined, TOKEN),
      parseGateReply("", TOKEN),
      parseGateReply("yes", TOKEN),
      parseGateReply("{}", TOKEN),
      parseGateReply(encodeGateReply({ t: "gateReply", d: "allow" }, OTHER), TOKEN),
      parseGateReply(JSON.stringify({ v: 1, k: TOKEN, t: "gateReply", d: "maybe" }), TOKEN),
      parseGateReply(JSON.stringify({ v: 1, k: TOKEN, t: "gateReply", d: "deny" }), TOKEN),
      parseGateReply(JSON.stringify({ v: 1, k: TOKEN, t: "gateReply", d: "allow", content: 42 }), TOKEN),
      parseGateReply(JSON.stringify({ v: 2, k: TOKEN, t: "gateReply", d: "allow" }), TOKEN),
    ];
    for (const result of failures) expect(result.ok).toBe(false);
  });
});

describe("ops", () => {
  const ops: BridgeOp[] = [
    { name: "ping" },
    { name: "config", config: { autoAllow: "nonWrites" } },
    { name: "plan", active: true, hideWriteTools: false },
    { name: "navigate", targetId: "a1b2c3d4", summarize: true, customInstructions: "要約は  日本語で 'quotes' \"dq\"" },
    { name: "reload" },
    { name: "refreshModels" },
    { name: "tools.set", active: ["read", "bash"] },
    { name: "label", targetId: "a1b2c3d4", label: "checkpoint-1" },
    { name: "label", targetId: "a1b2c3d4" },
  ];

  it.each(ops)("round-trips $name through the command prompt", (op) => {
    const encoded = encodeOp("op-1", op, TOKEN);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(encoded.value.startsWith("/pia {")).toBe(true);
    expect(encoded.value).not.toContain("\n");
    // Pi hands the command handler everything after "/pia ".
    const args = encoded.value.slice(BRIDGE_COMMAND_PREFIX.length);
    expect(parseOp(args, TOKEN)).toEqual({ ok: true, value: { v: 1, k: TOKEN, t: "op", id: "op-1", op } });
  });

  it("tolerates surrounding whitespace in the command arguments", () => {
    const encoded = encodeOp("op-2", { name: "ping" }, TOKEN);
    if (!encoded.ok) throw new Error("encode failed");
    const args = `  ${encoded.value.slice(BRIDGE_COMMAND_PREFIX.length)}  `;
    expect(parseOp(args, TOKEN).ok).toBe(true);
  });

  it("refuses to encode an invalid op", () => {
    expect(encodeOp("", { name: "ping" }, TOKEN)).toEqual({ ok: false, error: "invalid", detail: "id" });
    expect(encodeOp("x", { name: "navigate", targetId: "" }, TOKEN)).toMatchObject({ ok: false, error: "invalid" });
    expect(encodeOp("x", { name: "launch" } as unknown as BridgeOp, TOKEN)).toMatchObject({
      ok: false,
      error: "invalid",
    });
  });

  it("refuses an op over the size limit, on both sides", () => {
    const huge = "x".repeat(BRIDGE_LIMITS.opBytes);
    expect(encodeOp("x", { name: "navigate", targetId: "a", customInstructions: huge }, TOKEN)).toEqual({
      ok: false,
      error: "too-large",
    });
    expect(parseOp(`{"pad":"${huge}"}`, TOKEN)).toEqual({ ok: false, error: "too-large" });
  });

  it("rejects what a user could type by hand", () => {
    expect(parseOp("", TOKEN)).toMatchObject({ ok: false, error: "invalid" });
    expect(parseOp("reload", TOKEN)).toEqual({ ok: false, error: "bad-json" });
    expect(parseOp('{"t":"op","id":"1","op":{"name":"reload"}}', TOKEN)).toMatchObject({
      ok: false,
      error: "bad-version",
    });
    expect(parseOp(JSON.stringify({ v: 1, k: OTHER, t: "op", id: "1", op: { name: "reload" } }), TOKEN)).toEqual({
      ok: false,
      error: "bad-token",
    });
    expect(parseOp(JSON.stringify({ v: 1, k: TOKEN, t: "op", id: "1", op: { name: "rm" } }), TOKEN)).toMatchObject({
      ok: false,
      error: "invalid",
    });
  });
});

describe("mergeBridgeConfig", () => {
  it("applies a patch and clamps the preview size", () => {
    expect(mergeBridgeConfig(DEFAULT_BRIDGE_CONFIG, { autoAllow: "all" })).toEqual({
      autoAllow: "all",
      previewMaxBytes: BRIDGE_LIMITS.previewSideBytes,
    });
    expect(mergeBridgeConfig(DEFAULT_BRIDGE_CONFIG, { previewMaxBytes: 10 ** 12 }).previewMaxBytes).toBe(
      BRIDGE_LIMITS.previewSideBytes,
    );
    expect(mergeBridgeConfig(DEFAULT_BRIDGE_CONFIG, { previewMaxBytes: -5 }).previewMaxBytes).toBe(0);
    expect(mergeBridgeConfig(DEFAULT_BRIDGE_CONFIG, {}).autoAllow).toBe("readOnly");
  });
});

describe("utf8Bytes", () => {
  it("counts bytes, not characters", () => {
    expect(utf8Bytes("abc")).toBe(3);
    expect(utf8Bytes("日本語")).toBe(9);
    expect(utf8Bytes("🎉")).toBe(4);
  });
});
