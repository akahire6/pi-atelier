import { describe, expect, it } from "vitest";
import type { ConfigFileSnapshot } from "../config/apply";
import { sha256 } from "../config/jsoncEdit";
import {
  effectiveCompaction,
  proposeCompactionOverride,
  proposeRemoveCompactionOverride,
  tuningCandidates,
  tuningFor,
} from "./tuning";

const key = "llamacpp-8080/qwen";

describe("tuningFor (table)", () => {
  it.each([
    // W, proposed reserve, proposed keepRecent (docs/design/services.md §3.6)
    [4096, 2048, 1500],
    [8192, 2048, 2150],
    [16384, 2048, 5017],
    [32768, 4096, 10035],
    [56383, 7168, 17225],
  ])("W=%i → reserve %i, keepRecent %i", (w, reserve, keepRecent) => {
    expect(tuningFor({ key, contextWindow: w }, {})).toEqual({
      modelKey: key,
      contextWindow: w,
      current: { reserveTokens: 16384, keepRecentTokens: 20000 },
      proposed: { reserveTokens: reserve, keepRecentTokens: keepRecent },
    });
  });

  it.each([56384, 65536, 131072])("W=%i needs no override", (w) => {
    expect(tuningFor({ key, contextWindow: w }, {})).toBeUndefined();
  });

  it("does not propose for an undeclared window (Pi assumes 128000)", () => {
    expect(tuningFor({ key }, {})).toBeUndefined();
  });

  it("respects an existing override and sane ordinary settings", () => {
    const overridden = { compaction: { modelOverrides: { [key]: { reserveTokens: 1000 } } } };
    expect(tuningFor({ key, contextWindow: 8192 }, overridden)).toBeUndefined();
    const sane = { compaction: { reserveTokens: 2048, keepRecentTokens: 2000 } };
    expect(tuningFor({ key, contextWindow: 8192 }, sane)).toBeUndefined();
  });

  it("resolves each value independently, like Pi", () => {
    const settings = { compaction: { keepRecentTokens: 9000, modelOverrides: { [key]: { reserveTokens: 3000 } } } };
    expect(effectiveCompaction(settings, key)).toEqual({
      reserveTokens: 3000,
      keepRecentTokens: 9000,
      overridden: true,
    });
    expect(effectiveCompaction(settings, "other/x")).toEqual({
      reserveTokens: 16384,
      keepRecentTokens: 9000,
      overridden: false,
    });
  });

  it("lists candidates among configured models", () => {
    const list = tuningCandidates(
      [{ key: "a/small", contextWindow: 8192 }, { key: "a/big", contextWindow: 131072 }, { key: "a/unknown" }],
      {},
    );
    expect(list.map((t) => t.modelKey)).toEqual(["a/small"]);
  });
});

describe("compaction proposals", () => {
  const text = '{\n  "defaultProvider": "llamacpp-8080",\n  "compaction": {\n    "enabled": true\n  }\n}\n';
  const file: ConfigFileSnapshot = { path: "/agent/settings.json", exists: true, text, hash: sha256(text) };

  it("adds compaction.modelOverrides[provider/id] to settings.json", () => {
    const outcome = proposeCompactionOverride({ settingsFile: file, modelKey: key, contextWindow: 8192 });
    if (!outcome.ok) throw new Error(outcome.code);
    expect(outcome.proposal).toMatchObject({
      kind: "set-compaction-override",
      target: { kind: "settings.json" },
      summary: [{ code: "compaction-override-set", params: { modelKey: key } }],
      followUp: ["reload-session"],
    });
    expect(JSON.parse(outcome.proposal.after)).toEqual({
      defaultProvider: "llamacpp-8080",
      compaction: { enabled: true, modelOverrides: { [key]: { reserveTokens: 2048, keepRecentTokens: 2150 } } },
    });
    const removed = proposeRemoveCompactionOverride({
      settingsFile: { ...file, text: outcome.proposal.after, hash: sha256(outcome.proposal.after) },
      modelKey: key,
    });
    expect(removed.ok && JSON.parse(removed.proposal.after).compaction.modelOverrides).toEqual({});
  });

  it("refuses a settings.json that is not strict JSON", () => {
    const bad = '{ "a": 1, }';
    expect(
      proposeCompactionOverride({
        settingsFile: { ...file, text: bad, hash: sha256(bad) },
        modelKey: key,
        contextWindow: 8192,
      }),
    ).toMatchObject({ ok: false, code: "parse-error" });
  });
});
