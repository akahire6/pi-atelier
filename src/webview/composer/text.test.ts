import type { SlashCommandVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { deliveryFor } from "./actions";
import { checkImage } from "./images";
import {
  classifyDraft,
  deleteReferenceBefore,
  findMentions,
  findTrigger,
  insertWithSpacing,
  mentionText,
  needsArgument,
  rankCommands,
  segmentDraft,
  splitSegmentsAt,
} from "./text";

const tokens = (text: string) => segmentDraft(text).flatMap((s) => (s.kind ? [`${s.kind}:${s.text}`] : []));

describe("segmentDraft", () => {
  it("highlights references with line ranges and keeps the text intact", () => {
    const text = "fix @src/auth.ts#L10-L24 and @README.md, then";
    expect(tokens(text)).toEqual(["mention:@src/auth.ts#L10-L24", "mention:@README.md"]);
    expect(
      segmentDraft(text)
        .map((s) => s.text)
        .join(""),
    ).toBe(text);
  });

  it("does not treat email addresses as references but accepts them right after Japanese text", () => {
    expect(tokens("mail me at user@example.com")).toEqual([]);
    expect(tokens("この@src/a.tsを直して")).toEqual(["mention:@src/a.tsを直して"]);
    expect(tokens("この@src/a.ts を直して、@b.ts。")).toEqual(["mention:@src/a.ts", "mention:@b.ts"]);
  });

  it("highlights quoted references", () => {
    expect(tokens('see @"docs/my file.md"#L3 now')).toEqual(['mention:@"docs/my file.md"#L3']);
  });

  it("highlights a leading command and leading shell prefixes only", () => {
    expect(tokens("/compact keep @src/a.ts")).toEqual(["command:/compact", "mention:@src/a.ts"]);
    expect(tokens("  !! git log @{u}")).toEqual(["shell:!!"]);
    expect(tokens("!ls")).toEqual(["shell:!"]);
    expect(tokens("！！ls")).toEqual(["shell:！！"]);
    expect(tokens("see /compact")).toEqual([]);
    expect(tokens("/usr/bin/env node")).toEqual([]);
  });

  it("splits segments at an offset for the popup anchor", () => {
    const { before, after } = splitSegmentsAt(segmentDraft("ab @cd ef"), 4);
    expect(before.map((s) => s.text).join("")).toBe("ab @");
    expect(after.map((s) => s.text).join("")).toBe("cd ef");
    expect(after[0]).toMatchObject({ kind: "mention", start: 4 });
  });

  it("finds every reference", () => {
    expect(findMentions("@a @b x@c")).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
    ]);
  });
});

describe("findTrigger", () => {
  it("opens the command popup only for the first token", () => {
    expect(findTrigger("/com", 4, 4)).toEqual({ kind: "slash", start: 0, end: 4, query: "com" });
    expect(findTrigger("/", 1, 1)).toMatchObject({ kind: "slash", query: "" });
    expect(findTrigger("/compact now", 12, 12)).toBeNull();
    expect(findTrigger("hi /c", 5, 5)).toBeNull();
    expect(findTrigger("/usr/b", 6, 6)).toBeNull();
  });

  it("opens the mention popup while a reference is typed", () => {
    expect(findTrigger("look at @src/au", 15, 15)).toEqual({ kind: "mention", start: 8, end: 15, query: "src/au" });
    expect(findTrigger("@", 1, 1)).toMatchObject({ kind: "mention", query: "" });
    expect(findTrigger("user@exa", 8, 8)).toBeNull();
    expect(findTrigger("@src/a.ts#L1", 12, 12)).toBeNull();
    expect(findTrigger("@src/a.ts x", 11, 11)).toBeNull();
    // Caret in the middle of a reference.
    expect(findTrigger("@src/a.ts", 4, 4)).toBeNull();
    // A selection is not a caret.
    expect(findTrigger("@src", 1, 4)).toBeNull();
    // Inserted whole: no popup.
    expect(findTrigger("@src/a.ts", 9, 9, new Set(["@src/a.ts"]))).toBeNull();
  });

  it("opens for the full-width characters a Japanese IME types", () => {
    expect(findTrigger("これ＠au", 5, 5)).toMatchObject({ kind: "mention", start: 2, query: "au" });
    expect(findTrigger("／com", 4, 4)).toMatchObject({ kind: "slash", query: "com" });
  });
});

describe("classifyDraft", () => {
  it("maps prefixes the way Pi does", () => {
    expect(classifyDraft("   ")).toEqual({ kind: "empty" });
    expect(classifyDraft(" hello \n")).toEqual({ kind: "text", text: "hello" });
    expect(classifyDraft("!ls -la")).toEqual({ kind: "bash", command: "ls -la", excludeFromContext: false });
    expect(classifyDraft("!! git status")).toEqual({ kind: "bash", command: "git status", excludeFromContext: true });
    expect(classifyDraft("！ls")).toEqual({ kind: "bash", command: "ls", excludeFromContext: false });
    expect(classifyDraft("！！ls")).toEqual({ kind: "bash", command: "ls", excludeFromContext: true });
    expect(classifyDraft("!")).toEqual({ kind: "empty" });
    expect(classifyDraft("!!  ")).toEqual({ kind: "empty" });
    expect(classifyDraft("/compact keep the tests")).toEqual({
      kind: "command",
      name: "compact",
      args: "keep the tests",
      text: "/compact keep the tests",
    });
    expect(classifyDraft("/usr/bin is a path")).toEqual({ kind: "text", text: "/usr/bin is a path" });
  });
});

describe("editing helpers", () => {
  it("inserts with spacing", () => {
    expect(insertWithSpacing("fix", 3, 3, "@a.ts#L1-L2")).toEqual({
      text: "fix @a.ts#L1-L2 ",
      selectionStart: 16,
      selectionEnd: 16,
    });
    expect(insertWithSpacing("a  b", 2, 2, "@x")).toEqual({ text: "a @x b", selectionStart: 4, selectionEnd: 4 });
    expect(insertWithSpacing("", 0, 0, "@x").text).toBe("@x ");
    expect(insertWithSpacing("replace ME please", 8, 10, "@x").text).toBe("replace @x please");
  });

  it("quotes paths with spaces", () => {
    expect(mentionText("src/a.ts")).toBe("@src/a.ts");
    expect(mentionText("docs/my file.md")).toBe('@"docs/my file.md"');
  });

  it("quotes every path that would not read back whole, and reads each one back", () => {
    for (const path of ["議事録・12月.md", "img/logo@2x.png", "資料（最終版）.md", "out(1)", "notes.", "it's.md"]) {
      const text = mentionText(path);
      expect(text, path).toBe(`@"${path}"`);
      const draft = `see ${text} please`;
      const [found] = findMentions(draft);
      expect(found && draft.slice(found.start, found.end), path).toBe(text);
    }
    for (const path of ["src/a.ts", "src/lib/", "日本語/ファイル.md", "a-b_c.d.ts"]) {
      expect(mentionText(path), path).toBe(`@${path}`);
    }
  });

  it("removes a whole atomic reference with one Backspace", () => {
    const atomic = new Set(["@src/auth.ts"]);
    expect(deleteReferenceBefore("see @src/auth.ts", 16, atomic)).toEqual({
      text: "see ",
      selectionStart: 4,
      selectionEnd: 4,
    });
    expect(deleteReferenceBefore("see @src/a.ts#L1-L5", 19, new Set())).toMatchObject({ text: "see " });
    // A reference typed by hand is edited character by character.
    expect(deleteReferenceBefore("see @src/au", 11, atomic)).toBeNull();
    expect(deleteReferenceBefore("see @src/auth.ts ", 17, atomic)).toBeNull();
  });
});

describe("commands", () => {
  const cmd = (name: string, extra: Partial<SlashCommandVM> = {}): SlashCommandVM => ({
    name,
    source: "builtin",
    supported: true,
    ...extra,
  });

  it("ranks prefix matches first", () => {
    const list = [cmd("recompact"), cmd("compact"), cmd("copy"), cmd("review", { description: "compact review" })];
    expect(rankCommands(list, "comp").map((c) => c.name)).toEqual(["compact", "recompact", "review"]);
    expect(rankCommands(list, "").length).toBe(4);
  });

  it("only required arguments block running from the popup", () => {
    expect(needsArgument(cmd("name", { argHint: "<name>" }))).toBe(true);
    expect(needsArgument(cmd("compact", { argHint: "[instructions]" }))).toBe(false);
    expect(needsArgument(cmd("copy"))).toBe(false);
  });
});

describe("send delivery", () => {
  it("is auto when idle and follows enterWhileStreaming when running", () => {
    expect(deliveryFor("primary", false, "steer")).toBe("auto");
    expect(deliveryFor("alternate", false, "steer")).toBe("auto");
    expect(deliveryFor("primary", true, "steer")).toBe("steer");
    expect(deliveryFor("alternate", true, "steer")).toBe("followUp");
    expect(deliveryFor("primary", true, "followUp")).toBe("followUp");
    expect(deliveryFor("alternate", true, "followUp")).toBe("steer");
  });
});

describe("images", () => {
  it("accepts the four image types up to 10 MB", () => {
    expect(checkImage({ type: "image/png", size: 1000 })).toBe("ok");
    expect(checkImage({ type: "image/webp", size: 10 * 1024 * 1024 })).toBe("ok");
    expect(checkImage({ type: "image/jpeg", size: 10 * 1024 * 1024 + 1 })).toBe("tooLarge");
    expect(checkImage({ type: "image/svg+xml", size: 10 })).toBe("unsupported");
  });
});
