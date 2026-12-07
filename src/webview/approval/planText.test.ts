import { describe, expect, it } from "vitest";
import { asksUser } from "./planText";

describe("asksUser", () => {
  it("finds questions in prose, ASCII or full-width", () => {
    expect(asksUser("Which test runner do you use?")).toBe(true);
    expect(asksUser("1. 「泊まる必要はない」の意味 … どちらですか？（可処分日数も）")).toBe(true);
    expect(asksUser("## Plan\n\n1. Read the config\n2. Ask: keep the old API? If so, add a shim.")).toBe(true);
  });

  it("is false for a plain plan", () => {
    expect(asksUser("## Plan\n\n1. Await `refresh()`\n2. Cache the token\n")).toBe(false);
    expect(asksUser("")).toBe(false);
  });

  it("ignores question marks in code and links", () => {
    expect(asksUser("Use `user?.name` and `a ?? b`.")).toBe(false);
    expect(asksUser("See [the docs](https://example.com/page?id=2) and https://example.com/?q=x")).toBe(false);
    expect(asksUser("<https://example.com/a?b>")).toBe(false);
    expect(asksUser("1. Change the guard:\n\n```ts\nconst x = a?.b ?? c;\n```\n2. Run the tests\n")).toBe(false);
    expect(asksUser("1. Then:\n   ~~~\n   if (x) y? z\n   ~~~\nDone.")).toBe(false);
  });

  it("an unclosed code block runs to the end", () => {
    expect(asksUser("Plan:\n```\nwhat?")).toBe(false);
    expect(asksUser("Plan:\n```\ncode\n```\nShould I continue?")).toBe(true);
  });
});
