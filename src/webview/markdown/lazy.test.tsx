// @vitest-environment happy-dom
// The lazy parts for real: Shiki (JavaScript regex engine) and KaTeX loaded through dynamic import().
import { readySnapshot } from "@shared/protocol/fixtures";
import { act } from "react";
import { describe, expect, it } from "vitest";
import { renderWithStore } from "../platform/testing";
import { canHighlight, highlightCode, resolveLanguage } from "./highlight";
import { Markdown } from "./Markdown";

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

describe("highlighting", () => {
  it("resolves fence info strings", () => {
    expect(resolveLanguage("ts")).toBe("typescript");
    expect(resolveLanguage("TypeScript {1,3}")).toBe("typescript");
    expect(resolveLanguage("sh")).toBe("bash");
    expect(resolveLanguage("Dockerfile")).toBe("docker");
    expect(resolveLanguage("brainfuck")).toBeNull();
    expect(resolveLanguage("")).toBeNull();
    expect(canHighlight("x\n".repeat(5000))).toBe(false);
  });

  it("highlights a closed fence with Shiki and renders tokens as spans", async () => {
    const view = renderWithStore(readySnapshot("hl"), <Markdown text={"```ts\nconst a: number = 1; // one\n```"} />);
    await until(() => view.container.querySelector("pre[data-highlighted]") !== null);
    const pre = view.container.querySelector("pre[data-highlighted]");
    expect(pre?.textContent).toBe("const a: number = 1; // one");
    expect(pre?.querySelectorAll("span[style]").length).toBeGreaterThan(2);
    view.unmount();
  });

  it("tokenizes long code in chunks that continue the grammar state", async () => {
    // A block comment opened in the first chunk must still be a comment in the second one.
    const code = ["/* start", ...Array.from({ length: 200 }, (_, i) => `line ${i}`), "end */", "const x = 1;"].join(
      "\n",
    );
    const lines = await highlightCode(code, "typescript", "dark");
    expect(lines).toHaveLength(203);
    const comment = lines?.[150]?.[0]?.color;
    expect(comment).toBe(lines?.[1]?.[0]?.color);
    expect(lines?.[202]?.map((t) => t.content).join("")).toBe("const x = 1;");
    expect(lines?.[202]?.[0]?.color).not.toBe(comment);
  });

  it("uses the theme kind's Shiki theme", async () => {
    const dark = await highlightCode("let x = 1", "javascript", "dark");
    const light = await highlightCode("let x = 1", "javascript", "light");
    expect(dark?.[0]?.[0]?.color).toBeDefined();
    expect(dark?.[0]?.[0]?.color).not.toBe(light?.[0]?.[0]?.color);
  });
});

describe("math", () => {
  it("renders KaTeX lazily when renderMath is on", async () => {
    const view = renderWithStore(readySnapshot("m"), <Markdown text={"Area $\\pi r^2$ here"} />);
    expect(view.container.querySelector("code.pia-md-math--source")?.textContent).toBe("$\\pi r^2$");
    await until(() => view.container.querySelector(".katex") !== null);
    expect(view.container.querySelector(".katex-mathml")).not.toBeNull();
    view.unmount();
  });

  it("shows the TeX source when renderMath is off", () => {
    const view = renderWithStore(readySnapshot("m"), <Markdown text={"$$\nx^2\n$$"} />, {
      config: { renderMath: false },
    });
    expect(view.container.querySelector(".katex")).toBeNull();
    expect(view.container.querySelector("pre.pia-md-math--source")?.textContent).toBe("$$x^2$$");
    view.unmount();
  });
});
