import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARTICLE_MARKER, type FakePages, startFakePages } from "../../../test/mocks/fake-search";
import { extractHtml } from "./extract.entry";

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
