// @vitest-environment happy-dom
import { readySnapshot } from "@shared/protocol/fixtures";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Rendered, renderWithStore } from "../platform/testing";
import { ALL_TEXTS, EDGE_TEXTS } from "./fixtureTexts";
import { Markdown } from "./Markdown";

// Highlighting and math load lazily and asynchronously; these tests compare markup, so keep code plain.
vi.mock("./highlight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./highlight")>();
  return {
    ...actual,
    cachedHighlight: () => undefined,
    highlightCode: () => new Promise(() => {}),
    prepareLanguage: () => {},
  };
});

let views: Rendered[] = [];
afterEach(() => {
  for (const view of views) view.unmount();
  views = [];
});

function render(text: string, streaming = false): Rendered {
  const view = renderWithStore(readySnapshot("md"), <Markdown text={text} streaming={streaming} />, {
    config: { renderMath: false },
  });
  views.push(view);
  return view;
}

/** Canonical markup: attributes sorted (React may add them in another order), Base UI's per-mount ids dropped. */
function markup(root: Node): string {
  let out = "";
  for (const node of root.childNodes) {
    if (node.nodeType === 3) {
      out += JSON.stringify(node.textContent);
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    const attrs = [...el.attributes]
      .filter((a) => !(a.name === "id" && a.value.startsWith("base-ui-")))
      .map((a) => `${a.name}=${JSON.stringify(a.value)}`)
      .sort();
    out += `<${el.tagName.toLowerCase()} ${attrs.join(" ")}>${markup(el)}</>`;
  }
  return out;
}

function html(text: string, streaming = false): string {
  const view = render(text, streaming);
  const out = markup(view.container);
  view.unmount();
  views = views.filter((v) => v !== view);
  return out;
}

describe("streaming render", () => {
  for (const [name, text] of Object.entries(ALL_TEXTS)) {
    it(`incremental rendering equals full rendering: ${name}`, () => {
      const chars = Array.from(text);
      const live = render("", true);
      const step = Math.max(1, Math.ceil(chars.length / 60));
      for (let i = step; i < chars.length + step; i += step) {
        const prefix = chars.slice(0, Math.min(i, chars.length)).join("");
        live.rerender(<Markdown text={prefix} streaming />);
        expect(markup(live.container), `${name} @${prefix.length}`).toBe(html(prefix, true));
      }
      live.rerender(<Markdown text={text} streaming={false} />);
      expect(markup(live.container)).toBe(html(text, false));
    });
  }

  it("renders **強調。**次の文 bold at every prefix length while streaming", () => {
    const text = EDGE_TEXTS.cjkEmphasis ?? "";
    const chars = Array.from(text);
    const live = render("", true);
    for (let i = 3; i <= chars.length; i++) {
      const prefix = chars.slice(0, i).join("");
      live.rerender(<Markdown text={prefix} streaming />);
      const strong = live.container.querySelector("strong");
      expect(strong, prefix).not.toBeNull();
      expect("強調。".startsWith(strong?.textContent ?? "-"), prefix).toBe(true);
      expect(live.container.textContent).not.toContain("*");
    }
    live.rerender(<Markdown text={text} />);
    expect(live.container.querySelector("strong")?.textContent).toBe("強調。");
    expect(live.container.textContent).toBe("強調。次の文");
  });

  it("re-renders only the growing block", () => {
    const live = render("# Title\n\nFirst paragraph.\n\nSecond", true);
    const heading = live.container.querySelector("h1");
    const first = live.container.querySelectorAll("p")[0];
    live.rerender(<Markdown text={"# Title\n\nFirst paragraph.\n\nSecond paragraph grows"} streaming />);
    expect(live.container.querySelector("h1")).toBe(heading);
    expect(live.container.querySelectorAll("p")[0]).toBe(first);
    expect(live.container.querySelectorAll("p")[1]?.textContent).toBe("Second paragraph grows");
  });

  it("keeps an open fence as plain text with a writing hint, and a table that arrives row by row", () => {
    const live = render("```ts\nconst a = 1;\n", true);
    expect(live.container.querySelector(".pia-md-code[data-open]")).not.toBeNull();
    live.rerender(<Markdown text={"```ts\nconst a = 1;\n```\n"} streaming />);
    expect(live.container.querySelector(".pia-md-code[data-open]")).toBeNull();
    live.rerender(<Markdown text={"| a | b |\n|---|---|\n| 1 | 2 |"} streaming />);
    expect(live.container.querySelectorAll("tbody tr")).toHaveLength(1);
    live.rerender(<Markdown text={"| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |"} streaming />);
    expect(live.container.querySelectorAll("tbody tr")).toHaveLength(2);
  });

  it("resolves reference links defined after use", () => {
    const view = render(EDGE_TEXTS.refsAfterUse ?? "");
    const links = [...view.container.querySelectorAll("button.pia-md-link")].map((b) => b.textContent);
    expect(links).toEqual(["the docs", "spec"]);
  });
});

describe("line breaks", () => {
  it("keeps a single newline as a line break (one number per line, Japanese lines without stray spaces)", () => {
    const view = render("1\n2\n3\n\n一行目\n二行目");
    const paragraphs = view.container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.querySelectorAll("br")).toHaveLength(2);
    expect(paragraphs[1]?.querySelectorAll("br")).toHaveLength(1);
    expect(paragraphs[1]?.textContent).toBe("一行目二行目");
  });
});

describe("safety", () => {
  it("renders raw HTML as text, never as elements", () => {
    const view = render(EDGE_TEXTS.html ?? "");
    const root = view.container;
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("b")).toBeNull();
    expect(root.querySelector("[onclick]")).toBeNull();
    expect(root.textContent).toContain('<script>alert("x")</script>');
    expect(root.textContent).toContain('<div onclick="x()">block html</div>');
    expect(root.textContent).toContain("End & entities <ok> A");
  });

  it("never fetches images: they become chips", () => {
    const view = render(EDGE_TEXTS.images ?? "");
    expect(view.container.querySelector("img")).toBeNull();
    const chips = view.container.querySelectorAll(".pia-md-image");
    expect(chips).toHaveLength(2);
    act(() => (chips[0] as HTMLElement).click());
    expect(view.host.lastIntent("open.link")?.intent).toEqual({
      kind: "open.link",
      url: "https://example.com/a.png",
    });
  });

  it("has no anchors that could navigate the webview", () => {
    const view = render(`${EDGE_TEXTS.links}\n\n<a href="https://evil.test">x</a>`);
    expect(view.container.querySelector("a[href]")).toBeNull();
  });
});

describe("links", () => {
  function click(view: Rendered, text: string) {
    const button = [...view.container.querySelectorAll("button")].find((b) => b.textContent === text);
    expect(button, text).toBeDefined();
    act(() => button?.click());
  }

  it("sends open.link for URLs and open.file for paths", () => {
    const view = render(EDGE_TEXTS.links ?? "");
    click(view, "https://example.com");
    expect(view.host.lastIntent("open.link")?.intent).toEqual({ kind: "open.link", url: "https://example.com" });
    click(view, "file");
    expect(view.host.lastIntent("open.file")?.intent).toEqual({ kind: "open.file", path: "src/a.ts", line: 12 });
    click(view, "abs");
    expect(view.host.lastIntent("open.file")?.intent).toEqual({
      kind: "open.file",
      path: "/home/dev/app/x.ts",
      line: 3,
    });
    // An in-page anchor is plain text.
    expect([...view.container.querySelectorAll("button")].some((b) => b.textContent === "anchor")).toBe(false);
  });

  it("turns file references in prose and code spans into file links", () => {
    const view = render("See `src/auth.ts:38` and src/webview/App.tsx:12-20 or `os.path`.");
    click(view, "src/auth.ts:38");
    expect(view.host.lastIntent("open.file")?.intent).toEqual({ kind: "open.file", path: "src/auth.ts", line: 38 });
    click(view, "src/webview/App.tsx:12-20");
    expect(view.host.lastIntent("open.file")?.intent).toEqual({
      kind: "open.file",
      path: "src/webview/App.tsx",
      line: 12,
      endLine: 20,
    });
    expect([...view.container.querySelectorAll("button")].some((b) => b.textContent === "os.path")).toBe(false);
  });

  it("copies a code block through the copy intent", () => {
    const view = render("```py\nprint('hi')\n```");
    const copy = view.container.querySelector<HTMLButtonElement>(".pia-md-code__copy");
    act(() => copy?.click());
    expect(view.host.lastIntent("copy")?.intent).toEqual({ kind: "copy", text: "print('hi')" });
  });
});
