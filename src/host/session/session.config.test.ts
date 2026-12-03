// Configuration follow-ups and the bridge check, regressions from the correctness review (2026-12-02):
// F4 (a changed models.json entry for the current model), F5 (`/pia` that is not ours), F8 (a config change during a
// `!command` or a manual compaction) and F18 (a config change during the start handshake).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_PI_MODEL } from "./testing/fakes";
import { createHarness, NOW } from "./testing/harness";

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("compaction of a short conversation (live test, 2026-12-03)", () => {
  it("Pi's 'Nothing to compact' is an info toast, not a failure", async () => {
    const h = await createHarness();
    h.conn.on("compact", () => {
      throw new Error("Nothing to compact (session too small)");
    });
    expect(await h.session.handleIntent({ kind: "compact" })).toEqual({ ok: true, data: null });
    expect(await h.session.handleIntent({ kind: "slash.run", name: "compact" })).toEqual({ ok: true, data: null });
    expect(h.uiActions.filter((action) => action.t === "toast")).toEqual([
      { t: "toast", toast: { level: "info", code: "nothingToCompact" } },
      { t: "toast", toast: { level: "info", code: "nothingToCompact" } },
    ]);
  });

  it("a finished manual compaction says so (its divider is usually far above the bottom)", async () => {
    const h = await createHarness();
    h.conn.on("compact", () => ({
      summary: "s",
      firstKeptEntryId: "e1",
      tokensBefore: 12_550,
      estimatedTokensAfter: 2_100,
    }));
    expect(await h.session.handleIntent({ kind: "compact" })).toEqual({ ok: true, data: null });
    expect(h.uiActions.filter((action) => action.t === "toast")).toEqual([
      { t: "toast", toast: { level: "info", code: "compacted", params: { before: 12_550, after: 2_100 } } },
    ]);
  });

  it("other compaction errors still fail", async () => {
    const h = await createHarness();
    h.conn.on("compact", () => {
      throw new Error("Compaction failed: the model returned nothing");
    });
    const result = await h.session.handleIntent({ kind: "compact" });
    expect(result.ok).toBe(false);
    expect(h.uiActions.filter((action) => action.t === "toast")).toEqual([]);
  });
});

describe("F8: config changes wait for a running !command or manual compaction", () => {
  it("reloads only after the user's shell command has finished", async () => {
    const h = await createHarness();
    const bash = deferred<{ output: string; exitCode: number; cancelled: boolean; truncated: boolean }>();
    h.conn.on("bash", () => bash.promise);
    const pending = h.session.handleIntent({ kind: "bash", command: "npm test", excludeFromContext: false });
    await h.settle();
    h.session.applyConfigChange("reload-session");
    await h.settle();
    expect(h.bridge.ops.map((op) => op.name)).not.toContain("reload");
    bash.resolve({ output: "ok\n", exitCode: 0, cancelled: false, truncated: false });
    expect(await pending).toEqual({ ok: true, data: null });
    await h.settle();
    expect(h.bridge.ops.map((op) => op.name)).toContain("reload");
    expect(h.lastRow("userBash")).toMatchObject({ running: false, exitCode: 0 });
  });

  it("restarts only after a manual compaction has finished, even before compaction_start arrives", async () => {
    const h = await createHarness();
    const compact = deferred<{ summary: string; firstKeptEntryId: string; tokensBefore: number }>();
    h.conn.on("compact", () => compact.promise);
    const pending = h.session.handleIntent({ kind: "compact" });
    await h.settle();
    h.session.applyConfigChange("restart-session");
    await h.settle();
    h.emit({ type: "compaction_start", reason: "manual" });
    h.session.applyConfigChange("reload-session");
    await h.settle();
    h.emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
    await h.settle();
    // Pi answers `compact` after compaction_end: still nothing.
    expect(h.launcher.launches).toHaveLength(1);
    expect(h.bridge.ops.map((op) => op.name)).not.toContain("reload");
    compact.resolve({ summary: "s", firstKeptEntryId: "", tokensBefore: 10 });
    expect(await pending).toEqual({ ok: true, data: null });
    await h.settle();
    // The restart covers the reload.
    expect(h.launcher.launches).toHaveLength(2);
    expect(h.launcher.bridges[0]?.ops.map((op) => op.name)).not.toContain("reload");
    expect(h.snap.link.state).toBe("ready");
  });
});

describe("F18: config changes during the start handshake", () => {
  it("are applied once Pi is ready", async () => {
    const h = await createHarness({ noStart: true, launcher: { autoHello: false } });
    h.session.setVisible(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(h.snap.link.state).toBe("starting");
    h.session.applyConfigChange("refresh-models");
    h.bridge.sayHello();
    await h.settle();
    expect(h.snap.link.state).toBe("ready");
    expect(h.bridge.ops.map((op) => op.name)).toContain("refreshModels");
  });

  it("are dropped when there is no process (the next start reads the new configuration)", async () => {
    const h = await createHarness({ noStart: true });
    h.session.applyConfigChange("restart-session");
    h.session.setVisible(true);
    await h.settle();
    expect(h.launcher.launches).toHaveLength(1);
  });
});

describe("F4: refreshing models updates the current model", () => {
  it("selects the current model again when its definition changed, keeping the chat's thinking level", async () => {
    const h = await createHarness();
    expect(await h.intent({ kind: "thinking.set", level: "high" })).toEqual({ ok: true, data: null });
    // Like Pi: selecting a model applies the default thinking level.
    h.conn.on("set_model", () => {
      h.conn.state.thinkingLevel = "medium";
      return h.conn.state.model ?? LOCAL_PI_MODEL;
    });
    h.session.applyConfigChange("refresh-models");
    await h.settle();
    // Nothing changed for this model: no re-selection.
    expect(h.conn.requests.filter((r) => r.type === "set_model")).toEqual([]);
    expect(h.snap.model).toMatchObject({ contextWindow: 32_768, vision: false });

    // models.json now gives the model a larger window and image input; Pi's registry has the new definition.
    h.conn.state.model = { ...LOCAL_PI_MODEL, contextWindow: 65_536, input: ["text", "image"] };
    h.session.applyConfigChange("refresh-models");
    await h.settle();
    expect(h.bridge.ops.map((op) => op.name).filter((name) => name === "refreshModels")).toHaveLength(2);
    expect(h.conn.requests.filter((r) => r.type === "set_model").map((r) => r.params)).toEqual([
      { provider: "local", modelId: LOCAL_PI_MODEL.id },
    ]);
    expect(h.conn.requests.filter((r) => r.type === "set_thinking_level").map((r) => r.params)).toEqual([
      { level: "high" },
      { level: "high" },
    ]);
    expect(h.snap.model).toMatchObject({ contextWindow: 65_536, vision: true, thinking: "high" });
    expect(h.snap.context?.window).toBe(65_536);
    // A re-selection is not a model change the user made.
    expect(h.rows().filter((row) => row.kind === "notice" && row.code === "modelChanged")).toEqual([]);
    h.expectMirrored();
  });
});

describe("F5: /pia that is not ours", () => {
  it("restarts once, then stops Pi and shows the blocking bridgeConflict state", async () => {
    const other = "/repo/.pi/extensions/other.mjs";
    const h = await createHarness({
      setup: (connection) => {
        connection.on("get_commands", () => ({
          commands: [
            {
              name: "pia:1",
              source: "extension",
              sourceInfo: {
                path: "/ext/pi-ext/abc123/bridge.mjs",
                source: "cli",
                scope: "temporary",
                origin: "top-level",
              },
            },
            {
              name: "pia:2",
              source: "extension",
              sourceInfo: { path: other, source: "local", scope: "project", origin: "top-level" },
            },
          ],
        }));
      },
    });
    const result = await h.intent({ kind: "send", text: "hello", delivery: "auto" });
    for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(10);
    expect(result).toMatchObject({ ok: false, error: { code: "notReady" } });
    expect(h.launcher.launches).toHaveLength(2);
    expect(h.snap.onboarding).toEqual({ kind: "bridgeConflict", others: [other] });
    expect(h.conn.alive).toBe(false);
    expect(h.prompts()).toEqual([]);

    // Nothing starts Pi again by itself.
    expect(await h.intent({ kind: "send", text: "hello again", delivery: "auto" })).toMatchObject({ ok: false });
    expect(h.launcher.launches).toHaveLength(2);

    // "Restart Pi" tries again (here the clash is still there).
    await h.intent({ kind: "process.restart" });
    expect(h.launcher.launches).toHaveLength(3);
    expect(h.snap.onboarding).toBeUndefined();
    h.expectMirrored();
  });
});
