import { describe, expect, it } from "vitest";
import {
  COMPACTION_OVERRIDE_THRESHOLD,
  compactionBudget,
  defaultMaxTokens,
  estimateTokens,
  formatTruncationMarker,
  shouldProposeCompactionOverride,
  TRUNCATION_MARKER_PREFIX,
  toolOutputCapTokens,
  truncateToTokens,
  webFetchBudgetTokens,
  webSearchBudgetTokens,
} from "./budget";

describe("estimateTokens", () => {
  it("counts ASCII as a quarter token", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });

  it("counts every non-ASCII code point as one token", () => {
    expect(estimateTokens("日本語")).toBe(3);
    expect(estimateTokens("日本語abcd")).toBe(4);
    // A surrogate pair is one code point.
    expect(estimateTokens("😀😀")).toBe(2);
  });
});

describe("small-context table", () => {
  // The table in docs/design/services.md.
  const table = [
    { w: 8192, reserve: 2048, keepRecent: 2150, toolCap: 1000 },
    { w: 16384, reserve: 2048, keepRecent: 5017, toolCap: 1638 },
    { w: 32768, reserve: 4096, keepRecent: 10035, toolCap: 3276 },
    { w: 65536, reserve: 8192, keepRecent: 20000, toolCap: 6553 },
    { w: 131072, reserve: 16384, keepRecent: 20000, toolCap: 12500 },
  ];

  for (const row of table) {
    it(`W=${row.w}`, () => {
      expect(compactionBudget(row.w)).toEqual({ reserve: row.reserve, keepRecent: row.keepRecent });
      expect(toolOutputCapTokens(row.w)).toBe(row.toolCap);
    });
  }

  it("stays inside its clamps for degenerate input", () => {
    expect(compactionBudget(0)).toEqual({ reserve: 2048, keepRecent: 1500 });
    expect(compactionBudget(Number.NaN)).toEqual({ reserve: 2048, keepRecent: 1500 });
    expect(compactionBudget(4096)).toEqual({ reserve: 2048, keepRecent: 1500 });
    expect(compactionBudget(2_000_000)).toEqual({ reserve: 16384, keepRecent: 20000 });
    expect(toolOutputCapTokens(-1)).toBe(1000);
  });
});

describe("shouldProposeCompactionOverride", () => {
  it("proposes only below the threshold where Pi's defaults thrash", () => {
    expect(COMPACTION_OVERRIDE_THRESHOLD).toBe(56384);
    expect(shouldProposeCompactionOverride(8192)).toBe(true);
    expect(shouldProposeCompactionOverride(32768)).toBe(true);
    expect(shouldProposeCompactionOverride(56383)).toBe(true);
    expect(shouldProposeCompactionOverride(56384)).toBe(false);
    expect(shouldProposeCompactionOverride(65536)).toBe(false);
    expect(shouldProposeCompactionOverride(131072)).toBe(false);
    expect(shouldProposeCompactionOverride(0)).toBe(false);
  });
});

describe("defaultMaxTokens", () => {
  it("is min(16384, floor(W / 4))", () => {
    expect(defaultMaxTokens(8192)).toBe(2048);
    expect(defaultMaxTokens(16384)).toBe(4096);
    expect(defaultMaxTokens(32768)).toBe(8192);
    expect(defaultMaxTokens(65536)).toBe(16384);
    expect(defaultMaxTokens(131072)).toBe(16384);
    expect(defaultMaxTokens(0)).toBe(16384);
  });
});

describe("web budgets", () => {
  it("matches the documented examples", () => {
    expect(webFetchBudgetTokens(16384)).toBe(2458);
    expect(webSearchBudgetTokens(16384)).toBe(983);
    expect(webFetchBudgetTokens(65536)).toBe(8000);
    expect(webSearchBudgetTokens(65536)).toBe(2500);
  });

  it("covers the rest of the table", () => {
    expect(webFetchBudgetTokens(8192)).toBe(1229);
    expect(webSearchBudgetTokens(8192)).toBe(492);
    expect(webFetchBudgetTokens(32768)).toBe(4915);
    expect(webSearchBudgetTokens(32768)).toBe(1966);
    expect(webFetchBudgetTokens(131072)).toBe(8000);
    expect(webSearchBudgetTokens(131072)).toBe(2500);
  });

  it("shrinks the fetch page when the context is nearly full", () => {
    // 0.5 × (32768 − 28000 − 4096) = 336 → clamped up to the 500 floor.
    expect(webFetchBudgetTokens(32768, 28000)).toBe(500);
    // 0.5 × (32768 − 22000 − 4096) = 3336, below the 15% share of 4915.
    expect(webFetchBudgetTokens(32768, 22000)).toBe(3336);
    // An explicit reserve replaces the computed one.
    expect(webFetchBudgetTokens(32768, 22000, 8192)).toBe(1288);
    expect(webFetchBudgetTokens(32768, 40000)).toBe(500);
  });
});

describe("truncation", () => {
  it("formats the marker", () => {
    const marker = formatTruncationMarker(6553, 18210, "/tmp/pi-atelier-x/out.txt");
    expect(marker).toBe("[truncated by pi-atelier: ~6553/~18210 tokens. Full: /tmp/pi-atelier-x/out.txt]");
    expect(marker.startsWith(TRUNCATION_MARKER_PREFIX)).toBe(true);
    expect(formatTruncationMarker(10, 20)).toBe("[truncated by pi-atelier: ~10/~20 tokens.]");
  });

  it("returns the input untouched when it fits", () => {
    const res = truncateToTokens("hello world", 100);
    expect(res).toEqual({ truncated: false, head: "hello world", tail: "", keptTokens: 3, totalTokens: 3 });
  });

  it("keeps the head and respects the cap", () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n");
    const res = truncateToTokens(text, 100, "head");
    expect(res.truncated).toBe(true);
    expect(res.tail).toBe("");
    expect(res.keptTokens).toBeLessThanOrEqual(100);
    expect(res.keptTokens).toBeGreaterThan(70);
    expect(text.startsWith(res.head)).toBe(true);
    expect(res.head.endsWith("\n")).toBe(true);
    expect(res.totalTokens).toBe(estimateTokens(text));
  });

  it("keeps 30% head and 70% tail for shell output", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `out ${String(i).padStart(3, "0")} ${"y".repeat(20)}`);
    const text = lines.join("\n");
    const res = truncateToTokens(text, 200, "headTail");
    expect(res.truncated).toBe(true);
    expect(text.startsWith(res.head)).toBe(true);
    expect(text.endsWith(res.tail)).toBe(true);
    expect(res.keptTokens).toBeLessThanOrEqual(200);
    expect(estimateTokens(res.tail)).toBeGreaterThan(estimateTokens(res.head));
    expect(res.tail).toContain("out 399");
    expect(res.head).toContain("out 000");
    // Head and tail never overlap.
    expect(res.head.length + res.tail.length).toBeLessThan(text.length);
  });

  it("handles CJK text and a zero cap", () => {
    const text = "漢".repeat(500);
    const res = truncateToTokens(text, 120, "head");
    expect(res.head).toBe("漢".repeat(120));
    expect(res.keptTokens).toBe(120);
    expect(truncateToTokens(text, 0).head).toBe("");
  });
});
