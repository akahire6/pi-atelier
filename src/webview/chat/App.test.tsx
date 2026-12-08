// @vitest-environment happy-dom
import { readySnapshot, runScenario, SCENARIOS, scenarioBatches } from "@shared/protocol/fixtures";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { createTestPlatform } from "../platform/testing";
import { App } from "./App";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function mount(snapshot: Parameters<typeof createTestPlatform>[0], init?: Parameters<typeof createTestPlatform>[1]) {
  const { platform, host } = createTestPlatform(snapshot, init);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<App platform={platform} />));
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
    platform.dispose();
  });
  return { platform, host, container };
}

describe("App smoke test", () => {
  it.each(SCENARIOS.map((scenario) => [scenario.id, scenario] as const))(
    "renders %s from the initial snapshot through every batch to the final state",
    (_id, scenario) => {
      const { platform, host, container } = mount(scenario.initial);
      expect(container.querySelector(".pia-app")).not.toBeNull();
      for (const { batch } of scenarioBatches(scenario)) {
        act(() => host.emit({ type: "deltas", sessionKey: scenario.initial.sessionKey, ...batch }));
      }
      // The mirror reached the same state as applying the steps directly, without a resync.
      expect(host.postedOfType("resync")).toHaveLength(0);
      const final = runScenario(scenario);
      const mirrored = platform.store.getState().snapshot;
      expect({ ...mirrored, seq: final.seq }).toEqual(final);
    },
  );

  it.each(SCENARIOS.map((scenario) => [scenario.id, scenario] as const))(
    "renders the final state of %s directly, in an editor tab, in Japanese mode",
    (_id, scenario) => {
      const { container } = mount(runScenario(scenario), { init: { location: "editor", locale: "ja" } });
      expect(container.querySelector(".pia-app")?.getAttribute("data-location")).toBe("editor");
    },
  );

  it("shows the connecting state before the first snapshot", () => {
    const { container } = mount(null);
    expect(container.querySelector(".pia-app__connecting")).not.toBeNull();
  });

  it("replaces the transcript with the onboarding panel for blocking kinds and shows banners otherwise", () => {
    const blocking = mount(SCENARIOS.find((s) => s.id === "onboarding-pi-missing")?.initial ?? null);
    expect(blocking.container.querySelector(".pia-empty")).not.toBeNull();
    expect(blocking.container.querySelector('[data-placeholder="transcript"]')).toBeNull();
    const button = [...blocking.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Search again"),
    );
    act(() => button?.click());
    expect(blocking.host.lastIntent("onboarding.action")?.intent).toEqual({
      kind: "onboarding.action",
      action: "retryDetect",
    });

    const banner = mount(SCENARIOS.find((s) => s.id === "onboarding-server-down")?.initial ?? null);
    expect(banner.container.querySelector(".pia-banner")).not.toBeNull();
    expect(banner.container.querySelector('[data-placeholder="transcript"]')).not.toBeNull();
    // The unreachable server can be looked for again through the model services.
    const detect = [...banner.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Detect local servers"),
    );
    act(() => detect?.click());
    expect(banner.host.lastIntent("onboarding.action")?.intent).toEqual({
      kind: "onboarding.action",
      action: "detectServers",
    });
  });

  it("offers a restart in the footer after a single crash", () => {
    const { container, host } = mount(
      readySnapshot("c", { link: { state: "crashed", error: "exit:1", stderrTail: "boom" } }),
    );
    const restart = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Restart Pi"));
    expect(restart).toBeDefined();
    act(() => restart?.click());
    expect(host.lastIntent("process.restart")).toBeDefined();
  });

  it("says once that the model went quiet (the stall hint's seconds are not a live region)", async () => {
    const { container, platform } = mount(
      readySnapshot("c", { run: { phase: "generating", since: 0, startedAt: 0, stalledSince: 1 } }),
    );
    expect(container.querySelector(".pia-footer__hint")?.textContent).toContain("The local server may be busy.");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(platform.announcer.store.getState().polite).toBe(
      "No response from the model for a while. The local server may be busy.",
    );
  });

  // Correctness review F5: another extension's /pia blocks the chat instead of restarting Pi forever.
  it("explains a /pia conflict on the blocking panel and offers a restart", () => {
    const { container, host } = mount(
      readySnapshot("c", {
        link: { state: "cold" },
        onboarding: { kind: "bridgeConflict", others: ["/repo/.pi/extensions/other.mjs"] },
      }),
    );
    expect(container.querySelector(".pia-empty")).not.toBeNull();
    expect(container.querySelector('[data-placeholder="transcript"]')).toBeNull();
    expect(container.textContent).toContain("/pia");
    expect(container.textContent).toContain("/repo/.pi/extensions/other.mjs");
    const restart = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Restart Pi"));
    act(() => restart?.click());
    expect(host.lastIntent("process.restart")).toBeDefined();
  });
});
