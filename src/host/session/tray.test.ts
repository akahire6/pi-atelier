import { applyDeltas, type UiDelta } from "@shared/protocol/delta";
import { type AttachmentVM, type ChatSnapshot, emptySnapshot, type UserRowVM } from "@shared/protocol/viewmodel";
import { describe, expect, it } from "vitest";
import { FakeIde, selectionOf } from "../ide/testing";
import type { Logger } from "../ports";
import { Tray } from "./tray";

const CWD = "/work/app";
const A = `${CWD}/src/a.ts`;
const B = `${CWD}/src/b.ts`;
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function rig(ide = new FakeIde(), snapshot: Partial<ChatSnapshot> = {}) {
  let snap: ChatSnapshot = { ...emptySnapshot("k"), ...snapshot };
  const batches: UiDelta[][] = [];
  let n = 0;
  ide.existing.add(A).add(B);
  const tray = new Tray({
    cwd: CWD,
    ide,
    apply: (deltas) => {
      batches.push(deltas);
      snap = applyDeltas(snap, deltas);
    },
    current: () => snap,
    newId: () => `att-${++n}`,
    logger: silent,
  });
  return {
    ide,
    tray,
    batches,
    get chips(): AttachmentVM[] {
      return snap.tray;
    },
    brief(): string[] {
      return snap.tray.map((c) => `${c.kind}:${c.label}:${c.state}:${c.origin}`);
    },
  };
}

describe("live chips", () => {
  it("attaches a selection automatically and follows the editor", () => {
    const r = rig();
    r.ide.select(selectionOf(A, 3, ["one", "two"]));
    expect(r.brief()).toEqual(["selection:a.ts:3-4:on:auto"]);
    const id = r.chips[0]?.id;
    r.ide.select(selectionOf(A, 10, ["ten"]));
    expect(r.brief()).toEqual(["selection:a.ts:10:on:auto"]);
    expect(r.chips[0]?.id).toBe(id);
    r.ide.select(undefined);
    expect(r.chips).toEqual([]);
  });

  it("only suggests a large selection", () => {
    const r = rig();
    r.ide.select(
      selectionOf(
        A,
        1,
        Array.from({ length: 201 }, () => "x"),
      ),
    );
    expect(r.brief()).toEqual(["selection:a.ts:1-201:suggested:auto"]);
    r.ide.configure({ selectionAutoMaxTokens: 1 });
    r.ide.select(selectionOf(A, 1, ["a long line of code"]));
    expect(r.brief()).toEqual(["selection:a.ts:1:suggested:auto"]);
  });

  it("demotes a selection larger than the paste budget of a small context window", () => {
    const r = rig(new FakeIde(), { context: { tokens: 3_000, window: 4_096, percent: 73, autoCompact: true } });
    r.ide.select(
      selectionOf(
        A,
        1,
        Array.from({ length: 30 }, () => "x".repeat(80)),
      ),
    );
    expect(r.chips[0]?.state).toBe("suggested");
  });

  it("follows the settings", () => {
    const r = rig();
    r.ide.select(selectionOf(A, 1, ["x"]));
    r.ide.configure({ attachSelection: "suggest" });
    expect(r.brief()).toEqual(["selection:a.ts:1:suggested:auto"]);
    r.ide.configure({ attachSelection: "off" });
    expect(r.chips).toEqual([]);
  });

  it("suggests the active file unless another chip refers to it", () => {
    const r = rig();
    r.ide.activate({ abs: B });
    expect(r.brief()).toEqual(["file:b.ts:suggested:auto"]);
    r.ide.select(selectionOf(B, 1, ["x"]));
    expect(r.brief()).toEqual(["selection:b.ts:1:on:auto"]);
    r.ide.select(undefined);
    expect(r.brief()).toEqual(["file:b.ts:suggested:auto"]);
    r.ide.configure({ attachActiveFile: "auto" });
    expect(r.brief()).toEqual(["file:b.ts:on:auto"]);
    r.ide.configure({ attachActiveFile: "off" });
    expect(r.chips).toEqual([]);
  });

  it("does not offer the editor at all when the policies are off", () => {
    const ide = new FakeIde();
    ide.settingsValue = { ...ide.settingsValue, attachSelection: "off", attachActiveFile: "off" };
    const r = rig(ide);
    r.ide.select(selectionOf(A, 1, ["x"]));
    r.ide.activate({ abs: A });
    expect(r.chips).toEqual([]);
  });
});

describe("intents on chips", () => {
  it("de-duplicates: adding the same file twice gives one chip", () => {
    const r = rig();
    const first = r.tray.add({ kind: "file", abs: A });
    const second = r.tray.add({ kind: "file", abs: A });
    expect(second).toBe(first);
    expect(r.brief()).toEqual(["file:a.ts:on:user"]);
  });

  it("adding the suggested active file turns that chip on and pins it", () => {
    const r = rig();
    r.ide.activate({ abs: A });
    const suggested = r.chips[0]?.id;
    const id = r.tray.add({ kind: "file", abs: A });
    expect(id).toBe(suggested);
    expect(r.brief()).toEqual(["file:a.ts:on:user"]);
    r.ide.activate({ abs: B });
    expect(r.brief()).toEqual(["file:a.ts:on:user", "file:b.ts:suggested:auto"]);
  });

  it("attach.set pins a live chip: it stays when the editor moves on", () => {
    const r = rig();
    r.ide.select(
      selectionOf(
        A,
        1,
        Array.from({ length: 300 }, () => "x"),
      ),
    );
    const id = r.chips[0]?.id as string;
    expect(r.tray.set(id, "on")).toBe(true);
    r.ide.select(selectionOf(A, 5, ["five"]));
    expect(r.brief()).toEqual(["selection:a.ts:1-300:on:auto", "selection:a.ts:5:on:auto"]);
    expect(r.tray.set("nope", "on")).toBe(false);
  });

  it("a removed live chip is not offered again until the editor changes", () => {
    const r = rig();
    const one = selectionOf(A, 1, ["one"]);
    r.ide.select(one);
    expect(r.tray.remove(r.chips[0]?.id as string)).toBe(true);
    expect(r.chips).toEqual([]);
    r.ide.select({ ...one });
    expect(r.chips).toEqual([]);
    r.ide.select(selectionOf(A, 2, ["two"]));
    expect(r.brief()).toEqual(["selection:a.ts:2:on:auto"]);
    expect(r.tray.remove("nope")).toBe(false);
  });

  it("a chip the user changed stays removed: × after attach.set does not bring it back switched on", () => {
    const r = rig();
    r.ide.select(selectionOf(A, 3, ["secret = 1", "token = 2"]));
    const id = r.chips[0]?.id as string;
    r.tray.set(id, "suggested"); // "do not send this" (pins the chip)
    r.tray.remove(id); // then ×
    expect(r.chips).toEqual([]);
    expect(r.tray.prepare("fix the bug")).toBeUndefined();
    // Accepting a suggestion and then removing it behaves the same, for a selection and for the active file.
    r.ide.configure({ attachSelection: "suggest" });
    r.ide.select(selectionOf(B, 1, ["x"]));
    r.tray.set(r.chips[0]?.id as string, "on");
    r.tray.remove(r.chips[0]?.id as string);
    expect(r.chips).toEqual([]);
    r.ide.select(undefined);
    r.ide.activate({ abs: B });
    expect(r.brief()).toEqual(["file:b.ts:suggested:auto"]);
    r.tray.set(r.chips[0]?.id as string, "on");
    r.tray.remove(r.chips[0]?.id as string);
    expect(r.chips).toEqual([]);
    // Once the editor moves on, the editor is offered again.
    r.ide.select(selectionOf(B, 2, ["y"]));
    r.ide.activate({ abs: A });
    expect(r.brief()).toEqual(["selection:b.ts:2:suggested:auto", "file:a.ts:suggested:auto"]);
  });

  it("lists on chips first, then suggestions", () => {
    const r = rig();
    r.ide.activate({ abs: B });
    r.tray.add({ kind: "folder", abs: `${CWD}/src` });
    expect(r.brief()).toEqual(["folder:src/:on:user", "file:b.ts:suggested:auto"]);
  });
});

describe("sending", () => {
  it("expands the on chips, then clears them and keeps suggestions", () => {
    const r = rig();
    r.ide.activate({ abs: B });
    r.ide.select(selectionOf(A, 1, ["const a = 1;"]));
    r.tray.add({ kind: "file", abs: `${CWD}/README.md` });
    const prepared = r.tray.prepare("explain");
    expect(prepared?.message).toBe("explain\n\n@src/a.ts#L1\n```typescript\nconst a = 1;\n```\n\n@README.md");
    expect(prepared?.attachments.map((a) => a.kind)).toEqual(["selection", "file"]);
    r.tray.commit(prepared as NonNullable<typeof prepared>);
    expect(r.brief()).toEqual(["file:b.ts:suggested:auto"]);
    // The sent selection is not attached again while it stays the same; a new one is.
    r.ide.select(selectionOf(A, 1, ["const a = 1;"]));
    expect(r.brief()).toEqual(["file:b.ts:suggested:auto"]);
    r.ide.select(selectionOf(A, 2, ["const b = 2;"]));
    expect(r.brief()).toEqual(["selection:a.ts:2:on:auto", "file:b.ts:suggested:auto"]);
  });

  it("returns nothing to expand when no chip is on", () => {
    const r = rig();
    r.ide.activate({ abs: B });
    expect(r.tray.prepare("hi")).toBeUndefined();
  });

  it("keeps a chip that changed after the message was prepared", () => {
    const r = rig();
    r.ide.select(selectionOf(A, 1, ["one"]));
    const prepared = r.tray.prepare("x");
    r.ide.select(selectionOf(A, 2, ["two"]));
    r.tray.commit(prepared as NonNullable<typeof prepared>);
    expect(r.brief()).toEqual(["selection:a.ts:2:on:auto"]);
  });

  it("records the chips and the typed text on the user row", () => {
    const r = rig();
    r.ide.select(selectionOf(A, 1, ["one"]));
    const prepared = r.tray.prepare("typed") as NonNullable<ReturnType<Tray["prepare"]>>;
    r.tray.expectRow(prepared);
    const row: UserRowVM = {
      kind: "user",
      id: "u1",
      text: prepared.message,
      sentText: prepared.message,
      attachments: [],
      via: "steer",
    };
    expect(r.tray.userRowPatch(row)).toEqual({ attachments: prepared.attachments, text: "typed" });
    expect(r.tray.userRowPatch(row)).toBeUndefined();
    r.tray.expectRow(prepared);
    r.tray.forgetRow(prepared);
    expect(r.tray.userRowPatch(row)).toBeUndefined();
  });

  it("stops listening when disposed", () => {
    const r = rig();
    expect(r.ide.listenerCount).toBe(1);
    r.tray.dispose();
    expect(r.ide.listenerCount).toBe(0);
  });
});
