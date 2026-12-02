import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARTICLE_MARKER, type FakePages, startFakePages } from "../../../test/mocks/fake-search";
import { boundedHtml, extractHtml, flattenDeepNesting, MAX_EXTRACT_HTML_CHARS } from "./extract.entry";

let pages: FakePages;
beforeAll(async () => {
  pages = await startFakePages();
});
afterAll(async () => {
  await pages.close();
});

async function html(path: string): Promise<string> {
  return (await fetch(`${pages.url}${path}`)).text();
}

describe("extractHtml", () => {
  it("keeps the article and drops boilerplate, scripts and styles", async () => {
    const page = extractHtml(await html("/article"), "https://example.test/article");
    expect(page.title).toBe("Fake Article Title");
    expect(page.markdown).toContain(ARTICLE_MARKER);
    expect(page.markdown).toContain("## Second section");
    expect(page.markdown).toContain("```");
    expect(page.markdown).not.toContain("this script text must not appear");
    expect(page.markdown).not.toContain("font-family");
    expect(page.markdown).not.toContain("Subscribe to our newsletter");
    expect(page.markdown).not.toContain("Footer boilerplate");
  });

  it("makes relative links absolute", async () => {
    const page = extractHtml(await html("/article"), "https://example.test/article");
    expect(page.markdown).toContain("[related article](https://example.test/article?i=2)");
  });

  it("falls back to the body for pages Readability rejects", () => {
    const page = extractHtml(
      "<html><head><title>T</title><script>x()</script></head><body><nav>Menu</nav><p>Short body.</p></body></html>",
      "https://example.test/",
    );
    expect(page.title).toBe("T");
    expect(page.markdown).toBe("Short body.");
  });

  it("drops images and javascript links", () => {
    const page = extractHtml(
      '<html><body><p>Look <img src="/a.png" alt="pic"> here <a href="javascript:alert(1)">click</a> and <a href="#top">top</a>.</p></body></html>',
      "https://example.test/",
    );
    expect(page.markdown).toBe("Look here click and top.");
  });

  it("returns empty Markdown for an empty document", () => {
    expect(extractHtml("", "https://example.test/").markdown).toBe("");
  });
});

describe("input caps before parsing", () => {
  const nested = (depth: number, tag = "div") => `${`<${tag}>`.repeat(depth)}deep text${`</${tag}>`.repeat(depth)}`;
  /** Deepest element nesting as the scanner sees it (approximation used by the tests only). */
  const depthOf = (html: string) => {
    let depth = 0;
    let max = 0;
    for (const match of html.matchAll(/<(\/?)div\b[^>]*>/g)) {
      depth += match[1] ? -1 : 1;
      max = Math.max(max, depth);
    }
    return max;
  };

  it("leaves ordinary pages untouched", async () => {
    const page = await html("/article");
    expect(flattenDeepNesting(page)).toBe(page);
    expect(flattenDeepNesting(nested(128))).toBe(nested(128));
    // Unclosed list items and paragraphs are not nesting.
    const list = `<ul>${"<li><p>item".repeat(5000)}</ul>`;
    expect(flattenDeepNesting(list)).toBe(list);
  });

  it("drops the tags of elements nested deeper than the cap and keeps their text", () => {
    const flat = flattenDeepNesting(nested(5000), 128);
    expect(depthOf(flat)).toBe(128);
    expect(flat).toContain("deep text");
    expect(flat.match(/<div>/g)).toHaveLength(128);
    expect(flat.match(/<\/div>/g)).toHaveLength(128);
  });

  it("is not fooled by markup inside quoted attributes, comments and scripts", () => {
    const quoted = `<div title="a > b">${nested(200)}</div>`;
    expect(depthOf(flattenDeepNesting(quoted, 64))).toBe(64);
    const hidden = `<!-- ${"<div>".repeat(500)} --><script>"${"<div>".repeat(500)}"</script><p>after</p>`;
    expect(flattenDeepNesting(hidden, 8)).toBe(hidden);
  });

  it("finishes quickly on a page nested 20,000 deep (the parsers alone take minutes)", () => {
    const started = Date.now();
    const page = extractHtml(`<html><body>${nested(20_000)}</body></html>`, "https://example.test/");
    expect(page.markdown).toContain("deep text");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("cuts the input to the size cap", () => {
    const big = `<p>${"x".repeat(MAX_EXTRACT_HTML_CHARS + 100)}</p>`;
    expect(boundedHtml(big)).toHaveLength(MAX_EXTRACT_HTML_CHARS);
  });
});
