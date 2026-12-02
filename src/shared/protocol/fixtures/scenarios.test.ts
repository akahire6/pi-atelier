import { describe, expect, it } from "vitest";
import { applyBatch, applyDeltas, coalesceDeltas, type DeltaIssue, findRow } from "../delta";
import { parseWebMsg, serializeInit } from "../messages";
import { BLOCKING_ONBOARDING, type ChatSnapshot, UI_LIMITS, UI_SCHEMA } from "../viewmodel";
import { buildScenarios, getScenario, runScenario, SCENARIOS, scenarioBatches, snapshotAt } from "./index";

const REQUIRED = [
  "onboarding-pi-missing",
  "onboarding-no-model",
  "onboarding-server-down",
  "stream-thinking-answer",
  "tools-read-bash",
  "edit-approval",
  "multi-approval",
  "error-retry",
  "compaction",
  "long-session",
  "ext-dialogs",
  "queue-steer-followup",
  "plan-card",
  "japanese-cjk",
];

function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("scenario fixtures", () => {
  it("covers the required scenarios with unique ids", () => {
    const ids = SCENARIOS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of REQUIRED) expect(ids).toContain(id);
  });

  for (const scenario of SCENARIOS) {
    describe(scenario.id, () => {
      it("applies every delta without unreported no-ops", () => {
        const issues: DeltaIssue[] = [];
        const final = runScenario(scenario, (issue) => issues.push(issue));
        expect(issues).toEqual([]);
        expect(final.schema).toBe(UI_SCHEMA);
        expect(final.sessionKey).toBe(scenario.initial.sessionKey);
      });

      it("is plain JSON: no undefined values, classes or non-finite numbers", () => {
        expect(jsonRoundTrip(scenario.initial)).toStrictEqual(scenario.initial);
        for (const step of scenario.steps) expect(jsonRoundTrip(step.deltas)).toStrictEqual(step.deltas);
        expect(jsonRoundTrip(runScenario(scenario))).toStrictEqual(runScenario(scenario));
      });

      it("has ordered steps, unique row ids, and stays within the wire budgets", () => {
        let last = 0;
        for (const step of scenario.steps) {
          expect(step.at).toBeGreaterThanOrEqual(last);
          last = step.at;
          expect(JSON.stringify(step.deltas).length).toBeLessThanOrEqual(UI_LIMITS.deltaBatchBytes);
        }
        const final = runScenario(scenario);
        const ids = final.rows.map((row) => row.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(JSON.stringify(scenario.initial).length).toBeLessThanOrEqual(UI_LIMITS.snapshotBytes);
      });

      it("gives the same result when replayed as sequenced batches, coalesced or not", () => {
        let viaBatches: ChatSnapshot = scenario.initial;
        let coalesced: ChatSnapshot = scenario.initial;
        for (const { batch } of scenarioBatches(scenario)) {
          const applied = applyBatch(viaBatches, batch);
          expect(applied.status).toBe("apply");
          viaBatches = applied.snapshot;
          coalesced = applyDeltas(coalesced, coalesceDeltas(batch.deltas));
        }
        const direct = runScenario(scenario);
        expect({ ...viaBatches, seq: direct.seq }).toEqual(direct);
        expect(coalesced).toEqual(direct);
        expect(viaBatches.seq).toBe(scenario.initial.seq + scenario.steps.length);
      });

      it("keeps approvals and tool cards consistent at the end", () => {
        const final = runScenario(scenario);
        for (const pending of final.approvals) {
          if (pending.rowId) expect(findRow(final, pending.rowId)).toBeDefined();
        }
        if (final.plan) expect(findRow(final, final.plan.rowId)?.kind).toBe("assistant");
        if (final.run.activeRowId) expect(findRow(final, final.run.activeRowId)).toBeDefined();
      });
    });
  }

  it("streams finish: no block is left streaming once a run is idle", () => {
    for (const scenario of SCENARIOS) {
      const final = runScenario(scenario);
      if (final.run.phase !== "idle") continue;
      for (const row of final.rows) {
        if (row.kind !== "assistant") continue;
        expect(row.status, `${scenario.id}/${row.id}`).not.toBe("streaming");
        for (const block of row.blocks) {
          if (block.kind === "text" || block.kind === "thinking")
            expect(block.done, `${scenario.id}/${row.id}`).toBe(true);
        }
      }
    }
  });

  it("buildScenarios returns fresh data on every call", () => {
    const again = buildScenarios();
    expect(again).toHaveLength(SCENARIOS.length);
    expect(again[0]).not.toBe(SCENARIOS[0]);
    expect(again[0]).toEqual(SCENARIOS[0]);
  });
});

describe("scenario specifics", () => {
  it("onboarding scenarios start in the expected state", () => {
    expect(getScenario("onboarding-pi-missing")?.initial.onboarding?.kind).toBe("piMissing");
    expect(getScenario("onboarding-no-model")?.initial.onboarding?.kind).toBe("noModel");
    const down = getScenario("onboarding-server-down")?.initial.onboarding?.kind;
    expect(down).toBe("serverDown");
    expect(BLOCKING_ONBOARDING).toContain("piMissing");
    expect(BLOCKING_ONBOARDING).not.toContain(down);
  });

  it("the long session pages in all 300 rows in order", () => {
    const scenario = getScenario("long-session");
    if (!scenario) throw new Error("missing scenario");
    expect(scenario.initial.rows).toHaveLength(60);
    expect(scenario.initial.page).toEqual({ hasMoreBefore: true, hiddenBefore: 240 });
    const final = runScenario(scenario);
    expect(final.rows).toHaveLength(300);
    expect(final.page).toEqual({ hasMoreBefore: false, hiddenBefore: 0 });
    expect(final.rows[0]?.id).toBe("u001");
    expect(final.rows[299]?.id).toBe("a150");
    // Rows that were already loaded keep their identity through every prepend.
    expect(final.rows[240]).toBe(scenario.initial.rows[0]);
  });

  it("the edit approval shows a provisional diff, then the final one, then a checkpoint", () => {
    const scenario = getScenario("edit-approval");
    if (!scenario) throw new Error("missing scenario");
    const pendingAt = scenario.steps.find((step) =>
      step.deltas.some((d) => d.t === "set" && d.key === "approvals"),
    )?.at;
    if (pendingAt === undefined) throw new Error("no approval step");
    const during = snapshotAt(scenario, pendingAt);
    expect(during.approvals).toHaveLength(1);
    expect(during.approvals[0]?.diff?.added).toBe(2);
    expect(during.run.phase).toBe("awaitingApproval");
    const final = runScenario(scenario);
    expect(final.approvals).toHaveLength(0);
    const user = findRow(final, "u1");
    expect(user?.kind === "user" && user.checkpoint?.files).toBe(1);
  });

  it("multi-approval reaches three pending approvals, one nested under codemode", () => {
    const scenario = getScenario("multi-approval");
    if (!scenario) throw new Error("missing scenario");
    const peak = snapshotAt(scenario, 800);
    expect(peak.approvals).toHaveLength(3);
    expect(peak.approvals.filter((a) => a.parent?.toolName === "codemode")).toHaveLength(1);
    expect(runScenario(scenario).approvals).toHaveLength(0);
  });

  it("the Japanese scenario contains CJK emphasis that closes before more text", () => {
    const scenario = getScenario("japanese-cjk");
    if (!scenario) throw new Error("missing scenario");
    const row = findRow(runScenario(scenario), "a1");
    const text = row?.kind === "assistant" ? row.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("") : "";
    expect(text).toContain("**原因。**`refreshToken()`");
    expect(text).toContain("```ts");
  });
});

describe("messages", () => {
  it("parseWebMsg accepts valid messages and strips unknown fields", () => {
    expect(parseWebMsg({ type: "ready", schema: UI_SCHEMA, seq: 3, extra: 1 })).toEqual({
      ok: true,
      value: { type: "ready", schema: UI_SCHEMA, seq: 3 },
    });
    expect(parseWebMsg({ type: "resync", reason: "gap" })).toEqual({
      ok: true,
      value: { type: "resync", reason: "gap" },
    });
    expect(
      parseWebMsg({ type: "intent", reqId: "r1", intent: { kind: "send", text: "hi", delivery: "auto", evil: true } }),
    ).toEqual({
      ok: true,
      value: { type: "intent", reqId: "r1", intent: { kind: "send", text: "hi", delivery: "auto" } },
    });
    expect(parseWebMsg({ type: "log", level: "warn", message: "x" }).ok).toBe(true);
  });

  it("parseWebMsg rejects malformed messages", () => {
    const bad: unknown[] = [
      null,
      "ready",
      [],
      { type: "ready", schema: 99 },
      { type: "ready", schema: UI_SCHEMA, seq: -1 },
      { type: "resync", reason: "because" },
      { type: "intent", intent: { kind: "nope" } },
      { type: "intent", intent: { kind: "send", text: 5, delivery: "auto" } },
      { type: "intent", intent: { kind: "send", text: "hi" } },
      { type: "intent", reqId: 7, intent: { kind: "abort" } },
      { type: "intent", intent: { kind: "mode.set", mode: "yolo" } },
      { type: "intent", intent: { kind: "approval.resolve", id: "a", decision: "allowRule" } },
      { type: "intent", intent: { kind: "attach.add", source: "file" } },
      { type: "intent", intent: { kind: "attach.addImage", mime: "text/html", dataBase64: "AAAA" } },
      { type: "intent", intent: { kind: "open.file", path: "a.ts", endLine: 3 } },
      { type: "intent", intent: { kind: "label.set", rowId: "u1" } },
      { type: "intent", intent: { kind: "constructor" } },
      { type: "log", level: "fatal", message: "x" },
      { type: "eval", code: "1" },
    ];
    for (const input of bad) expect(parseWebMsg(input).ok, JSON.stringify(input)).toBe(false);
  });

  it("accepts a cleared label and optional fields", () => {
    expect(parseWebMsg({ type: "intent", intent: { kind: "label.set", rowId: "u1", label: null } }).ok).toBe(true);
    expect(parseWebMsg({ type: "intent", intent: { kind: "open.file", path: "a.ts", line: 3, endLine: 9 } }).ok).toBe(
      true,
    );
    expect(
      parseWebMsg({ type: "intent", intent: { kind: "approval.resolve", id: "a", decision: "deny", feedback: "no" } })
        .ok,
    ).toBe(true);
  });

  it("serializeInit escapes characters that could break out of a script element", () => {
    const text = serializeInit({
      schema: UI_SCHEMA,
      view: "chat",
      location: "sidebar",
      locale: "ja",
      l10n: { "Send </script><script>alert(1)</script>": "送信 & 実行\u2028" },
      config: {
        density: "standard",
        thinking: "collapsed",
        sendKey: "enter",
        enterWhileStreaming: "steer",
        pinPrompt: true,
        renderMath: true,
        renderMermaid: "off",
        maxContentWidth: 0,
        showPerf: true,
        meterThreshold: 0,
        showTimestamps: false,
      },
      theme: "dark",
      platform: "mac",
      productName: "Pi Atelier",
      extensionVersion: "0.1.0",
    });
    expect(text).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(text).l10n["Send </script><script>alert(1)</script>"]).toBe("送信 & 実行\u2028");
  });
});
