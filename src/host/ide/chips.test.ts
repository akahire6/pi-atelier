import { describe, expect, it } from "vitest";
import {
  activeFileChipState,
  attachmentVM,
  checkImageData,
  MAX_PROBLEMS,
  pasteBudgetTokens,
  payloadKey,
  pickProblems,
  selectionChipState,
} from "./chips";
import { FakeIde, selectionOf } from "./testing";
import type { IdeDiagnostic } from "./types";

const CWD = "/work/app";
const lines = (n: number, text = "x") => Array.from({ length: n }, () => text);

describe("selection chip state", () => {
  const small = selectionOf(`${CWD}/a.ts`, 1, lines(10));

  it("follows the policy", () => {
    expect(selectionChipState("off", small, 8000, 8000)).toBeUndefined();
    expect(selectionChipState("suggest", small, 8000, 8000)).toBe("suggested");
    expect(selectionChipState("auto", small, 8000, 8000)).toBe("on");
    expect(selectionChipState("auto", undefined, 8000, 8000)).toBeUndefined();
    expect(selectionChipState("auto", selectionOf(`${CWD}/a.ts`, 1, ["  ", ""]), 8000, 8000)).toBeUndefined();
  });

  it("demotes more than 200 lines to a suggestion", () => {
    expect(selectionChipState("auto", selectionOf(`${CWD}/a.ts`, 1, lines(200)), 8000, 8000)).toBe("on");
    expect(selectionChipState("auto", selectionOf(`${CWD}/a.ts`, 1, lines(201)), 8000, 8000)).toBe("suggested");
  });

  it("demotes selections over the token threshold or the paste budget", () => {
    // 4 000 ASCII characters ≈ 1 000 tokens.
    const big = selectionOf(`${CWD}/a.ts`, 1, lines(40, "y".repeat(99)));
    expect(selectionChipState("auto", big, 8000, 8000)).toBe("on");
    expect(selectionChipState("auto", big, 999, 8000)).toBe("suggested");
    expect(selectionChipState("auto", big, 8000, 999)).toBe("suggested");
    expect(selectionChipState("auto", big, 1000, 1000)).toBe("on");
  });

  it("offers the active file per policy", () => {
    expect(activeFileChipState("off")).toBeUndefined();
    expect(activeFileChipState("suggest")).toBe("suggested");
    expect(activeFileChipState("auto")).toBe("on");
  });
});

describe("paste budget", () => {
  it("scales with the context window and the room left", () => {
    expect(pasteBudgetTokens(32_768)).toBe(8192);
    expect(pasteBudgetTokens(8_192)).toBe(2048);
    expect(pasteBudgetTokens(200_000)).toBe(32_000);
    expect(pasteBudgetTokens(32_768, 26_000)).toBe(1336);
    expect(pasteBudgetTokens(4_096, 3_000)).toBe(500);
    expect(pasteBudgetTokens(Number.NaN)).toBe(500);
  });
});

describe("problems", () => {
  const diag = (abs: string, line: number, severity: IdeDiagnostic["severity"]): IdeDiagnostic => ({
    abs,
    line,
    column: 1,
    severity,
    message: `${severity} at ${line}`,
  });

  it("takes errors and warnings of the given file, ordered by line", () => {
    const ide = new FakeIde();
    ide.problems = [diag(`${CWD}/a.ts`, 9, "warning"), diag(`${CWD}/a.ts`, 2, "error"), diag(`${CWD}/a.ts`, 5, "info")];
    expect(pickProblems(ide, `${CWD}/a.ts`)).toEqual({
      abs: `${CWD}/a.ts`,
      items: [diag(`${CWD}/a.ts`, 2, "error"), diag(`${CWD}/a.ts`, 9, "warning")],
      total: 2,
    });
    expect(pickProblems(ide, `${CWD}/b.ts`)).toBeUndefined();
  });

  it("without a path: the active file when it has problems, else the workspace", () => {
    const ide = new FakeIde();
    ide.problems = [diag(`${CWD}/b.ts`, 1, "error"), diag(`${CWD}/a.ts`, 3, "error")];
    ide.activeValue = { abs: `${CWD}/a.ts` };
    expect(pickProblems(ide)?.abs).toBe(`${CWD}/a.ts`);
    ide.activeValue = { abs: `${CWD}/c.ts` };
    const all = pickProblems(ide);
    expect(all?.abs).toBeUndefined();
    expect(all?.items.map((d) => d.abs)).toEqual([`${CWD}/a.ts`, `${CWD}/b.ts`]);
    ide.problems = [];
    expect(pickProblems(ide)).toBeUndefined();
  });

  it("lists at most MAX_PROBLEMS and keeps the total", () => {
    const ide = new FakeIde();
    ide.problems = Array.from({ length: MAX_PROBLEMS + 7 }, (_, i) => diag(`${CWD}/a.ts`, i + 1, "error"));
    const picked = pickProblems(ide, `${CWD}/a.ts`);
    expect(picked?.items).toHaveLength(MAX_PROBLEMS);
    expect(picked?.total).toBe(MAX_PROBLEMS + 7);
  });
});

describe("chip view models and keys", () => {
  it("labels chips with raw data", () => {
    const sel = attachmentVM(
      "a1",
      { kind: "selection", abs: `${CWD}/src/auth.ts`, range: { start: 10, end: 24 }, text: "x" },
      "on",
      "auto",
      CWD,
    );
    expect(sel).toMatchObject({
      kind: "selection",
      label: "auth.ts:10-24",
      detail: "src/auth.ts#L10-L24",
      path: "src/auth.ts",
      range: { start: 10, end: 24 },
      inline: true,
      state: "on",
      origin: "auto",
    });
    expect(sel.estTokens).toBeGreaterThan(0);
    expect(attachmentVM("a2", { kind: "folder", abs: `${CWD}/src/lib` }, "on", "user", CWD)).toMatchObject({
      label: "lib/",
      detail: "src/lib/",
      path: "src/lib",
      inline: false,
    });
    expect(attachmentVM("a3", { kind: "file", abs: `${CWD}/README.md` }, "suggested", "auto", CWD)).toMatchObject({
      label: "README.md",
      detail: "README.md",
      inline: false,
      state: "suggested",
    });
    const problems = attachmentVM(
      "a4",
      { kind: "diagnostics", abs: `${CWD}/src/auth.ts`, items: [], total: 3 },
      "on",
      "user",
      CWD,
    );
    expect(problems).toMatchObject({ label: "auth.ts (3)", path: "src/auth.ts" });
    expect(
      attachmentVM("a5", { kind: "terminal", name: "zsh", text: "\n$ npm test\nok" }, "on", "user", CWD),
    ).toMatchObject({ label: "zsh", detail: "$ npm test" });
  });

  it("gives equal attachments equal keys", () => {
    const a = payloadKey({ kind: "file", abs: `${CWD}/a.ts` });
    expect(payloadKey({ kind: "file", abs: `${CWD}/a.ts` })).toBe(a);
    expect(payloadKey({ kind: "file", abs: `${CWD}/a.ts`, range: { start: 1, end: 2 } })).not.toBe(a);
    expect(payloadKey({ kind: "folder", abs: `${CWD}/src/` })).toBe(payloadKey({ kind: "folder", abs: `${CWD}/src` }));
    const s1 = selectionOf(`${CWD}/a.ts`, 1, ["one"]);
    const key = (s: typeof s1) => payloadKey({ kind: "selection", abs: s.abs, range: s, text: s.text });
    expect(key(s1)).toBe(key({ ...s1 }));
    expect(key(s1)).not.toBe(key({ ...s1, text: "two" }));
  });
});

describe("image validation", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString("base64");

  it("accepts real images of the declared type", () => {
    expect(checkImageData("image/png", PNG)).toBeNull();
    expect(checkImageData("image/jpeg", JPEG)).toBeNull();
    expect(checkImageData("image/gif", Buffer.from("GIF89a....").toString("base64"))).toBeNull();
    expect(checkImageData("image/webp", Buffer.from("RIFF\x10\0\0\0WEBPVP8 ").toString("base64"))).toBeNull();
  });

  it("refuses wrong types, bad base64, empty and oversized data", () => {
    expect(checkImageData("image/jpeg", PNG)).toMatch(/not a image\/jpeg/);
    expect(checkImageData("image/svg+xml", PNG)).toMatch(/unsupported/);
    expect(checkImageData("image/png", "not base64!")).toMatch(/base64/);
    expect(checkImageData("image/png", "")).toMatch(/base64/);
    const huge = `iVBORw0K${"A".repeat(14_000_000)}`;
    expect(checkImageData("image/png", huge.slice(0, huge.length - (huge.length % 4)))).toMatch(/too large/);
  });
});
