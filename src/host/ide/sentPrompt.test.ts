import path from "node:path";
import type { AttachmentVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { attachmentVM, type TrayPayload } from "./chips";
import { expandPrompt } from "./prompt";
import { parseSentPrompt, sentAttachments } from "./sentPrompt";

// A native absolute path (C:\work\app on Windows), as VS Code reports the session's folder.
const CWD = path.resolve("/work/app");
const at = (rel: string) => path.join(CWD, rel);

const expand = (typed: string, payloads: TrayPayload[], budgetTokens = 8000) =>
  expandPrompt({ typed, payloads, cwd: CWD, budgetTokens }).message;

/** What the live row shows, without the fields that depend on how the chip was added. */
function shape(vm: AttachmentVM) {
  const { id: _id, origin: _origin, estTokens: _tokens, ...rest } = vm;
  return rest;
}

/** Parses the expansion of `payloads` and checks that the chips look like the live ones. */
function roundTrip(typed: string, payloads: TrayPayload[], budgetTokens?: number) {
  const message = expand(typed, payloads, budgetTokens);
  const parsed = parseSentPrompt(message);
  expect(parsed?.typed).toBe(typed.replace(/\s+$/, ""));
  const restored = sentAttachments("r:", parsed?.chips ?? [], CWD);
  return { message, parsed, restored };
}

const diagnostics: TrayPayload = {
  kind: "diagnostics",
  abs: at("src/auth.ts"),
  total: 2,
  items: [
    { abs: at("src/auth.ts"), line: 12, column: 5, severity: "error", message: "Bad.", source: "ts", code: "2322" },
    { abs: at("src/auth.ts"), line: 30, column: 1, severity: "warning", message: "Unused." },
  ],
};

describe("parseSentPrompt", () => {
  it("takes every kind of block apart and gives the chips the live labels", () => {
    const payloads: TrayPayload[] = [
      {
        kind: "selection",
        abs: at("src/auth.ts"),
        range: { start: 2, end: 4 },
        text: "a\n\n````b\n",
        languageId: "typescript",
      },
      { kind: "file", abs: at("src/api.ts"), range: { start: 5, end: 9 } },
      { kind: "folder", abs: at("src/lib") },
      { kind: "file", abs: at("my docs/read me.md") },
      { kind: "file", abs: path.resolve("/elsewhere/notes.txt") },
      diagnostics,
      { kind: "terminal", name: "zsh (1)", text: "$ npm test\n\nFAIL\n" },
    ];
    const { parsed, restored } = roundTrip("Why does this fail?\n\nSee below.  ", payloads);
    expect(parsed?.chips.map((c) => c.kind)).toEqual([
      "selection",
      "file",
      "folder",
      "file",
      "file",
      "diagnostics",
      "terminal",
    ]);
    const live = payloads.map((p, i) => attachmentVM(`l${i}`, p, "on", "user", CWD));
    expect(restored.map(shape)).toEqual(live.map(shape));
    expect(restored.map((a) => a.id)).toEqual(["r:1", "r:2", "r:3", "r:4", "r:5", "r:6", "r:7"]);
    expect(restored.every((a) => (a.estTokens ?? 0) > 0)).toBe(true);
  });

  it("lists the files of problems in several files and counts the unlisted ones", () => {
    const { restored } = roundTrip("fix", [
      {
        kind: "diagnostics",
        total: 5,
        items: [
          { abs: at("src/a.ts"), line: 1, column: 1, severity: "error", message: "x" },
          { abs: at("src/b.ts"), line: 7, column: 2, severity: "warning", message: "y" },
        ],
      },
    ]);
    expect(restored).toEqual([
      expect.objectContaining({ kind: "diagnostics", label: "app (5)", detail: "src/a.ts, src/b.ts", inline: true }),
    ]);
  });

  it("reads blocks cut to the budget", () => {
    const { parsed } = roundTrip(
      "t",
      [
        { kind: "selection", abs: at("src/a.ts"), range: { start: 1, end: 4 }, text: "aaaa\nbbbb\ncccc\ndddd" },
        { kind: "terminal", text: "x".repeat(400) },
        diagnostics,
      ],
      3,
    );
    expect(parsed?.chips).toEqual([
      expect.objectContaining({ kind: "selection", display: "src/a.ts", range: { start: 1, end: 4 } }),
      expect.objectContaining({ kind: "terminal" }),
      expect.objectContaining({ kind: "diagnostics", display: "src/auth.ts" }),
    ]);
  });

  it("leaves text alone that is not followed by blocks only", () => {
    for (const text of [
      "just a question",
      "@src/a.ts",
      "first paragraph\n\nsecond paragraph",
      "look at\n\n@src/a.ts\n\nand tell me why",
      "look at\n\n@src/a.ts#L1-L2\n```ts\nunclosed",
      "Problems:\n\nnone",
      "  \n\n@src/a.ts",
      "x\n\nTerminal selection:\n```sh\nls\n```",
    ]) {
      expect(parseSentPrompt(text)).toBeUndefined();
    }
  });

  it("keeps blank lines and paragraphs of the typed text, splitting at the earliest point that works", () => {
    const message = expand("intro\n\nmore detail", [{ kind: "file", abs: at("a.ts") }]);
    expect(parseSentPrompt(message)).toMatchObject({ typed: "intro\n\nmore detail", chips: [{ kind: "file" }] });
  });
});
