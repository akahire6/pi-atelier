import { describe, expect, it } from "vitest";
import { DIALOG_SCHEME, dialogDocumentName } from "./dialogEditor";

describe("dialog documents", () => {
  it("live on their own scheme, named after the dialog as one harmless Markdown file name", () => {
    expect(DIALOG_SCHEME).toBe("pia-dialog");
    expect(dialogDocumentName("Release notes")).toBe("Release notes.md");
    expect(dialogDocumentName("a/b\\c?#%")).toBe("a-b-c___.md");
    expect(dialogDocumentName("notes.md")).toBe("notes.md");
    expect(dialogDocumentName("")).toBe("file.md");
    expect(dialogDocumentName("x".repeat(200))).toHaveLength(63);
  });
});
