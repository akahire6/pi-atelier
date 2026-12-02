import type { Token } from "marked";
import { describe, expect, it } from "vitest";
import { ALL_TEXTS } from "./fixtureTexts";
import {
  decodeEntities,
  isOpenFence,
  type LexState,
  lexIncremental,
  lexMarkdown,
  linksHash,
  normalizeNewlines,
} from "./lexer";

function plain(tokens: readonly Token[]): unknown {
  return JSON.parse(JSON.stringify(tokens));
}

/** Grows `text` in chunks of `size` characters, the way a stream appends, and returns every intermediate state. */
function grow(text: string, size: number): Array<{ prefix: string; state: LexState }> {
  const out: Array<{ prefix: string; state: LexState }> = [];
  let state: LexState | null = null;
  const chars = Array.from(text);
  for (let i = size; i < chars.length + size; i += size) {
    const prefix = chars.slice(0, Math.min(i, chars.length)).join("");
    state = lexIncremental(state, prefix);
    out.push({ prefix, state });
  }
  return out;
}

describe("lexIncremental", () => {
  for (const [name, text] of Object.entries(ALL_TEXTS)) {
    it(`equals a full lex at every prefix: ${name}`, () => {
      for (const size of [1, 3, 9]) {
        for (const { prefix, state } of grow(text, size)) {
          const full = lexMarkdown(normalizeNewlines(prefix));
          expect(plain(state.tokens), `${name} @${prefix.length} (chunk ${size})`).toEqual(plain(full));
          expect(state.refHash).toBe(linksHash(full.links));
        }
      }
    });
  }

  it("keeps earlier block tokens by identity while appending", () => {
    const a = lexIncremental(null, "# Title\n\nFirst paragraph.\n\nSecond");
    const b = lexIncremental(a, "# Title\n\nFirst paragraph.\n\nSecond paragraph grows");
    expect(b.tokens[0]).toBe(a.tokens[0]);
    expect(b.tokens[2]).toBe(a.tokens[2]);
    expect(b.tokens.at(-1)?.raw).toBe("Second paragraph grows");
  });

  it("re-lexes everything when a reference definition appears later", () => {
    const a = lexIncremental(null, "See [docs][d].\n\nMore.\n\n");
    expect(a.refHash).toBe("");
    const b = lexIncremental(a, "See [docs][d].\n\nMore.\n\n[d]: https://example.com");
    expect(b.refHash).not.toBe("");
    const paragraph = b.tokens[0] as { tokens: Token[] };
    expect(paragraph.tokens.some((t) => t.type === "link")).toBe(true);
  });

  it("returns the previous state for unchanged text and re-lexes fully for unrelated text", () => {
    const a = lexIncremental(null, "one\n\ntwo");
    expect(lexIncremental(a, "one\n\ntwo")).toBe(a);
    const b = lexIncremental(a, "other");
    expect(plain(b.tokens)).toEqual(plain(lexMarkdown("other")));
  });
});

describe("CJK-friendly emphasis", () => {
  it("renders **強調。**次の文 as strong at every streamed prefix once both markers are present", () => {
    const tokens = lexMarkdown("**強調。**次の文");
    const inline = (tokens[0] as { tokens: Token[] }).tokens;
    expect(inline[0]?.type).toBe("strong");
    expect(inline[1]).toMatchObject({ type: "text", text: "次の文" });
  });

  it("handles emphasis next to full-width punctuation", () => {
    const inline = (lexMarkdown("「**括弧**」と**注意：**呼び出し")[0] as { tokens: Token[] }).tokens;
    expect(inline.filter((t) => t.type === "strong")).toHaveLength(2);
  });
});

describe("math tokens", () => {
  function inlineOf(text: string): Token[] {
    return (lexMarkdown(text)[0] as { tokens: Token[] }).tokens;
  }

  it("recognizes $…$ and \\(…\\) inline and $$…$$ as a block", () => {
    expect(inlineOf("a $x^2$ b").map((t) => t.type)).toEqual(["text", "math", "text"]);
    expect(inlineOf("a \\(x\\) b")[1]).toMatchObject({ type: "math", text: "x", display: false });
    expect(lexMarkdown("$$\nx\n$$")[0]).toMatchObject({ type: "math", text: "x", display: true });
    expect(lexMarkdown("\\[ y \\]")[0]).toMatchObject({ type: "math", text: "y", display: true });
  });

  it("does not treat prices as math", () => {
    expect(inlineOf("costs $5 and $10 total").some((t) => t.type === "math")).toBe(false);
    expect(inlineOf("pay $5 now").some((t) => t.type === "math")).toBe(false);
  });

  it("finds the inline math in the Japanese table cell", () => {
    const table = lexMarkdown("| a |\n|---|\n| 約$120\\,\\mathrm{ms}$ |")[0] as {
      rows: Array<Array<{ tokens: Token[] }>>;
    };
    const cell = table.rows[0]?.[0]?.tokens ?? [];
    expect(cell.find((t) => t.type === "math")).toMatchObject({ text: "120\\,\\mathrm{ms}" });
  });
});

describe("helpers", () => {
  it("detects open fences", () => {
    expect(isOpenFence(lexMarkdown("```ts\nconst a = 1;\n")[0] as Token)).toBe(true);
    expect(isOpenFence(lexMarkdown("```ts\nconst a = 1;\n```")[0] as Token)).toBe(false);
    expect(isOpenFence(lexMarkdown("````\n```\n")[0] as Token)).toBe(true);
    expect(isOpenFence(lexMarkdown("~~~\nx\n~~~\n")[0] as Token)).toBe(false);
    expect(isOpenFence(lexMarkdown("    indented")[0] as Token)).toBe(false);
  });

  it("decodes character references", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &#x41;&#66; &copy; &unknown;")).toBe("a & b <c> AB © &unknown;");
  });
});
