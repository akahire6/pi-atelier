// @vitest-environment happy-dom
import type { PermissionMode } from "@shared/protocol/common";
import { readySnapshot } from "@shared/protocol/fixtures";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import { afterEach, describe, expect, it } from "vitest";
import { type Rendered, renderWithStore, settle } from "../platform/testing";
import { ModePicker } from "./ModePicker";
import { byText, click, focus, KEYS, press } from "./testUtils";

const views: Rendered[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

/** The picker inside a stand-in composer (lane 7 marks its root with `data-pia-composer`). */
function mount(snapshot: ChatSnapshot) {
  const view = renderWithStore(
    snapshot,
    <div data-pia-composer="">
      <textarea aria-label="Message" />
      <ModePicker />
    </div>,
  );
  views.push(view);
  return view;
}

const modeSets = (view: Rendered) =>
  view.host.intents().flatMap((intent) => (intent.kind === "mode.set" ? [intent.mode] : []));
const pill = (view: Rendered) => view.container.querySelector<HTMLElement>(".pia-mode-pill");
const setMode = (view: Rendered, mode: PermissionMode, from: number) =>
  view.emit({ type: "deltas", sessionKey: "t", from, to: from + 1, deltas: [{ t: "set", key: "mode", value: mode }] });

async function openMenu(view: Rendered) {
  view.emit({ type: "ui", action: { t: "openPicker", picker: "mode" } });
  await settle();
}

const menuItem = (label: string) =>
  [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')].find((item) =>
    item.textContent?.includes(label),
  );

describe("ModePicker", () => {
  it("shows the current mode as a pill with an accessible name and the warning look for Auto", () => {
    const view = mount(readySnapshot("t"));
    expect(pill(view)?.textContent).toContain("Ask");
    expect(pill(view)?.getAttribute("aria-label")).toBe("Approval mode: Ask");
    const auto = mount(readySnapshot("t", { mode: "auto" }));
    expect(pill(auto)?.getAttribute("data-mode")).toBe("auto");
    expect(pill(auto)?.querySelector(".codicon-warning")).not.toBeNull();
  });

  it("cycles with Shift+Tab in the composer, skipping Auto until it was confirmed", () => {
    const view = mount(readySnapshot("t"));
    const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
    focus(textarea);
    expect(press(textarea, KEYS.shiftTab).defaultPrevented).toBe(true);
    // The host has not answered yet: the next press keeps moving forward.
    press(textarea, KEYS.shiftTab);
    expect(modeSets(view)).toEqual(["acceptEdits", "plan"]);
    setMode(view, "plan", 0);
    press(textarea, KEYS.shiftTab);
    expect(modeSets(view)).toEqual(["acceptEdits", "plan", "ask"]);
  });

  it("does not cycle during IME composition or outside the composer", () => {
    const view = mount(readySnapshot("t"));
    const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
    press(textarea, { ...KEYS.shiftTab, isComposing: true });
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    try {
      expect(press(outside, KEYS.shiftTab).defaultPrevented).toBe(false);
    } finally {
      outside.remove();
    }
    expect(modeSets(view)).toEqual([]);
  });

  it("offers only Ask and Plan in an untrusted workspace, greying the others with the reason", async () => {
    const view = mount(readySnapshot("t", { modes: ["ask", "plan"], trust: { workspace: false, project: "none" } }));
    const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
    press(textarea, KEYS.shiftTab);
    expect(modeSets(view)).toEqual(["plan"]);

    await openMenu(view);
    const autoEdit = menuItem("Auto-edit");
    expect(autoEdit?.getAttribute("aria-disabled")).toBe("true");
    expect(autoEdit?.textContent).toContain("Not available in an untrusted workspace");
    expect(menuItem("Auto (Pi native)")?.getAttribute("aria-disabled")).toBe("true");
    expect(menuItem("Plan")?.textContent).toContain("Read-only: explore and propose a plan");
    click(autoEdit);
    await settle();
    expect(modeSets(view)).toEqual(["plan"]);
  });

  it("picks a mode from the menu (openPicker opens it)", async () => {
    const view = mount(readySnapshot("t"));
    await openMenu(view);
    expect(menuItem("Ask")?.getAttribute("aria-checked")).toBe("true");
    click(menuItem("Auto-edit"));
    await settle();
    expect(modeSets(view)).toEqual(["acceptEdits"]);
  });

  it("asks once before switching to Auto; afterwards Auto is chosen directly and joins the Shift+Tab cycle", async () => {
    const view = mount(readySnapshot("t"));
    await openMenu(view);
    click(menuItem("Auto (Pi native)"));
    await settle();
    expect(modeSets(view)).toEqual([]);
    expect(document.body.textContent).toContain("Switch to Auto (Pi native)?");
    // "Back" returns to the list without switching.
    click(menuItem("Back"));
    await settle();
    expect(menuItem("Auto-edit")).toBeDefined();
    click(menuItem("Auto (Pi native)"));
    await settle();
    click(menuItem("Switch to Auto"));
    await settle();
    expect(modeSets(view)).toEqual(["auto"]);

    setMode(view, "acceptEdits", 0);
    const textarea = view.container.querySelector("textarea") as HTMLTextAreaElement;
    press(textarea, KEYS.shiftTab);
    expect(modeSets(view)).toEqual(["auto", "auto"]);

    setMode(view, "ask", 1);
    await openMenu(view);
    click(menuItem("Auto (Pi native)"));
    await settle();
    expect(modeSets(view)).toEqual(["auto", "auto", "auto"]);
    expect(byText(document.body, "[role='menuitem']", "Switch to Auto")).toBeUndefined();
  });
});
