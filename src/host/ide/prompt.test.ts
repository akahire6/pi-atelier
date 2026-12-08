import path from "node:path";
import type { ImageRef } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import type { TrayPayload } from "./chips";
import { expandPrompt, renderPayload } from "./prompt";

// A native absolute path (C:\work\app on Windows), as VS Code reports the session's folder.
const CWD = path.resolve("/work/app");
const at = (rel: string) => path.join(CWD, rel);
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const REF: ImageRef = { id: "img1", mime: "image/png", bytes: 70 };

const expand = (typed: string, payloads: TrayPayload[], budgetTokens = 8000) =>
  expandPrompt({ typed, payloads, cwd: CWD, budgetTokens });

const selection = (rel: string, start: number, text: string, languageId?: string): TrayPayload => ({
  kind: "selection",
  abs: at(rel),
  range: { start, end: start + text.replace(/\n$/, "").split("\n").length - 1 },
  text,
  ...(languageId ? { languageId } : {}),
});

describe("expandPrompt goldens", () => {
  it("pastes a selection as a fenced block headed by @path#Lx-Ly", () => {
    const result = expand("fix the token refresh", [
      selection("src/auth.ts", 10, "const t = getToken();\nif (!t) {\n  return null;\n", "typescript"),
    ]);
    expect(result.message).toBe(
      "fix the token refresh\n\n@src/auth.ts#L10-L12\n```typescript\nconst t = getToken();\nif (!t) {\n  return null;\n```",
    );
    expect(result.images).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("sends files and folders as path references, one per line", () => {
    const result = expand("look", [
      { kind: "file", abs: at("src/session.ts") },
      { kind: "folder", abs: at("src/lib") },
      { kind: "file", abs: at("src/a.ts"), range: { start: 3, end: 3 } },
    ]);
    expect(result.message).toBe("look\n\n@src/session.ts\n@src/lib/\n@src/a.ts#L3");
  });

  it("does not repeat a reference the user typed", () => {
    const result = expand("fix @src/auth.ts and @src/lib/ please", [
      { kind: "file", abs: at("src/auth.ts") },
      { kind: "folder", abs: at("src/lib") },
      { kind: "file", abs: at("src/auth.ts"), range: { start: 1, end: 4 } },
    ]);
    expect(result.message).toBe("fix @src/auth.ts and @src/lib/ please\n\n@src/auth.ts#L1-L4");
  });

  it("lists the problems of one file", () => {
    const result = expand("why?", [
      {
        kind: "diagnostics",
        abs: at("src/auth.ts"),
        total: 2,
        items: [
          {
            abs: at("src/auth.ts"),
            line: 12,
            column: 5,
            severity: "error",
            message: "Type 'string' is not assignable\n  to type 'number'.",
            source: "ts",
            code: "2322",
          },
          {
            abs: at("src/auth.ts"),
            line: 30,
            column: 1,
            severity: "warning",
            message: "'x' is declared but its value is never read.",
            source: "ts",
            code: "6133",
          },
        ],
      },
    ]);
    expect(result.message).toBe(
      "why?\n\nProblems in @src/auth.ts:\n" +
        "- L12:5 error [ts 2322]: Type 'string' is not assignable to type 'number'.\n" +
        "- L30:1 warning [ts 6133]: 'x' is declared but its value is never read.",
    );
  });

  it("lists problems of several files with references, and says how many were left out", () => {
    const result = expand("fix these", [
      {
        kind: "diagnostics",
        total: 3,
        items: [
          {
            abs: at("src/a.ts"),
            line: 1,
            column: 1,
            severity: "error",
            message: "'foo' is not defined.",
            source: "eslint",
            code: "no-undef",
          },
          { abs: at("src/b.ts"), line: 7, column: 2, severity: "warning", message: "Unused." },
        ],
      },
    ]);
    expect(result.message).toBe(
      "fix these\n\nProblems:\n" +
        "- @src/a.ts#L1 error [eslint no-undef]: 'foo' is not defined.\n" +
        "- @src/b.ts#L7 warning: Unused.\n" +
        "- (1 more not listed)",
    );
  });

  it("pastes the terminal selection as a text block", () => {
    const result = expand("tests fail", [
      { kind: "terminal", name: "zsh", text: "$ npm test\r\n> vitest run\r\nFAIL src/a.test.ts\r\n\r\n" },
    ]);
    expect(result.message).toBe(
      "tests fail\n\nTerminal selection (zsh):\n```text\n$ npm test\n> vitest run\nFAIL src/a.test.ts\n```",
    );
  });

  it("sends images as image parts and leaves the text alone", () => {
    const result = expand("what is this?", [{ kind: "image", mime: "image/png", data: PNG, ref: REF }]);
    expect(result.message).toBe("what is this?");
    expect(result.images).toEqual([{ type: "image", data: PNG, mimeType: "image/png" }]);
  });

  it("expands a mix in tray order, keeping typed mentions as they are", () => {
    const result = expand("Why does @src/auth.ts fail? See @src/api.ts#L5-L9 too.", [
      selection("src/auth.ts", 2, "line2\nline3", "typescript"),
      { kind: "file", abs: at("src/auth.ts") },
      { kind: "file", abs: at("src/api.ts"), range: { start: 5, end: 9 } },
      { kind: "folder", abs: at("src/lib") },
      { kind: "file", abs: at("README.md") },
      {
        kind: "diagnostics",
        abs: at("src/auth.ts"),
        total: 1,
        items: [
          {
            abs: at("src/auth.ts"),
            line: 3,
            column: 1,
            severity: "error",
            message: "Cannot find name 'refresh'.",
            source: "ts",
            code: "2304",
          },
        ],
      },
      { kind: "terminal", name: "zsh", text: "npm test" },
      { kind: "image", mime: "image/png", data: PNG, ref: REF },
    ]);
    expect(result.message).toBe(
      [
        "Why does @src/auth.ts fail? See @src/api.ts#L5-L9 too.",
        "",
        "@src/auth.ts#L2-L3",
        "```typescript",
        "line2",
        "line3",
        "```",
        "",
        "@src/lib/",
        "@README.md",
        "",
        "Problems in @src/auth.ts:",
        "- L3:1 error [ts 2304]: Cannot find name 'refresh'.",
        "",
        "Terminal selection (zsh):",
        "```text",
        "npm test",
        "```",
      ].join("\n"),
    );
    expect(result.images).toHaveLength(1);
  });

  it("returns the typed text unchanged when nothing is attached", () => {
    expect(expand("  hello  \n", []).message).toBe("  hello  \n");
  });

  it("cuts pasted text to the budget with an explicit truncated line", () => {
    const result = expand("t", [selection("src/big.ts", 1, "aaaa\nbbbb\ncccc\ndddd")], 3);
    expect(result.message).toBe(
      "t\n\n@src/big.ts#L1-L4\n```\naaaa\nbbbb\n```\n[truncated by pi-atelier: ~3/~5 tokens. Full: @src/big.ts#L1-L4]",
    );
    expect(result.truncated).toBe(true);
  });

  it("shares one budget between pasted blocks, in tray order", () => {
    const result = expand(
      "t",
      [selection("src/a.ts", 1, "aaaa\nbbbb"), { kind: "terminal", text: "x".repeat(400) }],
      3,
    );
    // The selection (3 tokens) fits; nothing is left for the terminal text, which says so.
    expect(result.message).toBe(
      "t\n\n@src/a.ts#L1-L2\n```\naaaa\nbbbb\n```\n\nTerminal selection:\n```text\n[truncated by pi-atelier: ~0/~100 tokens.]\n```",
    );
  });

  it("keeps the start and the end of long terminal text", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
    const result = expand("t", [{ kind: "terminal", text: lines }], 100);
    const body = result.message.split("```text\n")[1] ?? "";
    expect(body.startsWith("line 1\n")).toBe(true);
    expect(body).toMatch(/\n\[truncated by pi-atelier: ~\d+\/~\d+ tokens\.]\n/);
    expect(body.endsWith("line 200\n```")).toBe(true);
  });

  it("uses a longer fence when the content has backticks, and quotes paths with spaces", () => {
    const result = expand("t", [
      { kind: "selection", abs: at("my dir/a.md"), range: { start: 1, end: 1 }, text: "use ```js``` here" },
      { kind: "file", abs: "/elsewhere/x.ts" },
    ]);
    expect(result.message).toBe('t\n\n@"my dir/a.md"#L1\n````\nuse ```js``` here\n````\n\n@/elsewhere/x.ts');
  });

  it("maps editor language ids to fence tags", () => {
    expect(renderPayload(selection("a.tsx", 1, "x", "typescriptreact"), CWD)).toBe("@a.tsx#L1\n```tsx\nx\n```");
    expect(renderPayload(selection("a.txt", 1, "x", "plaintext"), CWD)).toBe("@a.txt#L1\n```\nx\n```");
  });
});
