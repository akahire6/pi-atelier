import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TRUNCATION_MARKER_PREFIX } from "@shared/budget";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import piAtelierGuard from "./index";
import {
  capTokensFor,
  FullOutputStore,
  GUARD_CONFIG_ENV,
  guardModeFor,
  readGuardConfig,
  resetGuardConfigForTests,
  truncateToolResult,
} from "./truncate";

let dir: string;
beforeEach(() => {
  resetGuardConfigForTests();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pia-guard-")));
});
afterEach(() => {
  resetGuardConfigForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

const lines = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n");

describe("configuration", () => {
  it("reads PIA_GUARD_CONFIG once, removes it from the environment and keeps it for /reload", () => {
    const env: NodeJS.ProcessEnv = {
      [GUARD_CONFIG_ENV]: JSON.stringify({ enabled: true, capTokens: 500, outputDir: dir }),
    };
    expect(readGuardConfig(env)).toEqual({ enabled: true, capTokens: 500, outputDir: dir });
    expect(env[GUARD_CONFIG_ENV]).toBeUndefined();
    expect(readGuardConfig({})).toEqual({ enabled: true, capTokens: 500, outputDir: dir });
  });

  it("defaults to enabled and ignores junk", () => {
    expect(readGuardConfig({ [GUARD_CONFIG_ENV]: "{not json" })).toEqual({ enabled: true });
    resetGuardConfigForTests();
    expect(readGuardConfig({ [GUARD_CONFIG_ENV]: '{"enabled":false,"capTokens":-3,"outputDir":"rel"}' })).toEqual({
      enabled: false,
    });
  });

  it("guards the right tools", () => {
    expect(guardModeFor("bash")).toBe("headTail");
    for (const tool of ["read", "grep", "find", "ls", "mcp__github__search"]) expect(guardModeFor(tool)).toBe("head");
    for (const tool of ["web_search", "web_fetch", "edit", "write"]) expect(guardModeFor(tool)).toBeUndefined();
  });

  it("sizes the cap from the context window unless fixed", () => {
    expect(capTokensFor({ enabled: true }, 8192)).toBe(1000);
    expect(capTokensFor({ enabled: true }, 65536)).toBe(6553);
    expect(capTokensFor({ enabled: true }, undefined)).toBe(12500);
    expect(capTokensFor({ enabled: true, capTokens: 300 }, 65536)).toBe(300);
  });
});

describe("truncateToolResult", () => {
  it("keeps the head of a read result, adds the visible marker and saves the full text (0600)", () => {
    const store = new FullOutputStore(dir);
    const full = lines(2000);
    const out = truncateToolResult({
      toolName: "read",
      input: { path: "big.txt" },
      content: [{ type: "text", text: full }],
      capTokens: 200,
      store,
    });
    if (!out) throw new Error("not truncated");
    const textPart = out.content[0]?.text ?? "";
    expect(textPart.startsWith("line 1\nline 2\n")).toBe(true);
    expect(textPart).not.toContain("line 2000");
    expect(textPart).toMatch(/\[truncated by pi-atelier: ~\d+\/~\d+ tokens\. Full: .+\]$/);
    expect(out.fullPath && fs.readFileSync(out.fullPath, "utf8")).toBe(full);
    if (process.platform !== "win32" && out.fullPath) {
      expect(fs.statSync(out.fullPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("keeps 30 % head and 70 % tail of bash output", () => {
    const store = new FullOutputStore(dir);
    const out = truncateToolResult({
      toolName: "bash",
      input: { command: "make" },
      content: [{ type: "text", text: lines(3000) }],
      capTokens: 400,
      store,
    });
    const t = out?.content[0]?.text ?? "";
    const [head, tail] = t.split(/\[truncated by pi-atelier:[^\]]*\]\n/);
    expect(head?.startsWith("line 1\n")).toBe(true);
    expect(tail?.endsWith("line 3000")).toBe(true);
    expect((tail?.length ?? 0) > (head?.length ?? 0) * 1.8).toBe(true);
  });

  it("leaves small results, unguarded tools and empty text alone", () => {
    const store = new FullOutputStore(dir);
    expect(
      truncateToolResult({
        toolName: "read",
        input: {},
        content: [{ type: "text", text: "short" }],
        capTokens: 100,
        store,
      }),
    ).toBeUndefined();
    expect(
      truncateToolResult({
        toolName: "web_fetch",
        input: {},
        content: [{ type: "text", text: lines(5000) }],
        capTokens: 10,
        store,
      }),
    ).toBeUndefined();
    expect(
      truncateToolResult({ toolName: "read", input: {}, content: [{ type: "image", data: "x" }], capTokens: 1, store }),
    ).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("keeps images and structured content", () => {
    const store = new FullOutputStore(dir);
    const out = truncateToolResult({
      toolName: "mcp__db__query",
      input: {},
      content: [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: lines(4000) },
      ],
      structuredContent: { rows: 4000 },
      capTokens: 100,
      store,
    });
    expect(out?.content.map((p) => p.type)).toEqual(["image", "text"]);
    expect(out?.structuredContent).toEqual({ rows: 4000 });
  });

  it("points a read of a saved output back at the same file", () => {
    const store = new FullOutputStore(dir);
    const first = truncateToolResult({
      toolName: "bash",
      input: {},
      content: [{ type: "text", text: lines(3000) }],
      capTokens: 100,
      store,
    });
    const saved = first?.fullPath as string;
    const again = truncateToolResult({
      toolName: "read",
      input: { path: saved },
      content: [{ type: "text", text: lines(3000) }],
      capTokens: 100,
      store,
    });
    expect(again?.fullPath).toBe(saved);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it("estimates CJK text pessimistically", () => {
    const store = new FullOutputStore(dir);
    const out = truncateToolResult({
      toolName: "read",
      input: {},
      content: [{ type: "text", text: "日本語".repeat(500) }],
      capTokens: 100,
      store,
    });
    expect(out?.content[0]?.text?.indexOf(TRUNCATION_MARKER_PREFIX)).toBeLessThanOrEqual(110);
  });
});

describe("FullOutputStore", () => {
  it("prunes old outputs", () => {
    const store = new FullOutputStore(dir);
    const file = store.save("x", "bash") as string;
    const old = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(file, old, old);
    store.prune();
    expect(fs.existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a planted symlink as its folder", () => {
    const target = path.join(dir, "elsewhere");
    fs.mkdirSync(target);
    const link = path.join(dir, "link");
    fs.symlinkSync(target, link);
    const store = new FullOutputStore(link);
    const file = store.save("x", "bash") as string;
    expect(file.startsWith(link)).toBe(false);
    expect(fs.readdirSync(target)).toEqual([]);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});

describe("extension factory", () => {
  type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
  function load(config: Record<string, unknown>): Handler | undefined {
    process.env[GUARD_CONFIG_ENV] = JSON.stringify(config);
    let handler: Handler | undefined;
    const pi = {
      on: (name: string, h: Handler) => {
        if (name === "tool_result") handler = h;
      },
    };
    piAtelierGuard(pi as unknown as ExtensionAPI);
    expect(process.env[GUARD_CONFIG_ENV]).toBeUndefined();
    return handler;
  }
  const ctx = { cwd: dir, getContextUsage: () => ({ contextWindow: 8192, tokens: 100, percent: 1 }), model: undefined };

  it("is a no-op when disabled", () => {
    expect(load({ enabled: false })).toBeUndefined();
  });

  it("cuts model-issued calls and skips nested ones", () => {
    const handler = load({ enabled: true, outputDir: dir });
    const event = {
      toolName: "read",
      toolCallId: "c1",
      input: { path: "x" },
      content: [{ type: "text", text: lines(3000) }],
      isError: false,
    };
    const replaced = handler?.(event, ctx) as { content: { text: string }[] } | undefined;
    expect(replaced?.content[0]?.text).toContain(TRUNCATION_MARKER_PREFIX);
    expect(replaced).not.toHaveProperty("structuredContent");
    expect(handler?.({ ...event, parentToolCallId: "p1", toolCallId: "p1/1" }, ctx)).toBeUndefined();
  });
});
