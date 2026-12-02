// @vitest-environment happy-dom
import { readySnapshot } from "@shared/protocol/fixtures";
import type { ExtUiVM } from "@shared/protocol/viewmodel";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { type Rendered, renderWithStore } from "../platform/testing";
import { click } from "./testUtils";
import { StatusStrip, Widgets } from "./Widgets";

const ESC = String.fromCharCode(0x1b);

const EXT: ExtUiVM = {
  statuses: { lint: "lint ok", deploy: `${ESC}[32mdeploying${ESC}[39m` },
  widgets: [
    {
      key: "deploy-plan",
      lines: ["── Deploy plan ──", "1. build", `2. ${ESC}[33mmigrate database${ESC}[39m`, "3. restart workers"],
      placement: "aboveEditor",
    },
    { key: "todo", lines: ["<b>not html</b>"], placement: "belowEditor" },
  ],
};

const views: Rendered[] = [];
afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

function mount(ui: ReactNode, ext: ExtUiVM = EXT) {
  const view = renderWithStore(readySnapshot("t", { ext }), ui);
  views.push(view);
  return view;
}

describe("Widgets", () => {
  it("renders the widgets of one placement with ANSI colors as styled spans", () => {
    const view = mount(<Widgets placement="aboveEditor" />);
    const body = view.container.querySelector(".pia-widget__body");
    expect(view.container.querySelector(".pia-widget__key")?.textContent).toBe("deploy-plan");
    expect(body?.textContent).toBe("── Deploy plan ──\n1. build\n2. migrate database\n3. restart workers\n");
    expect(body?.querySelector(".pia-ansi-fg-yellow")?.textContent).toBe("migrate database");
    expect(view.container.textContent).not.toContain("not html");
  });

  it("never interprets widget text as HTML", () => {
    const view = mount(<Widgets placement="belowEditor" />);
    expect(view.container.querySelector("b")).toBeNull();
    expect(view.container.querySelector(".pia-widget__body")?.textContent).toContain("<b>not html</b>");
  });

  it("collapses and remembers the choice per widget key", () => {
    const view = mount(<Widgets placement="aboveEditor" />);
    click(view.container.querySelector(".pia-widget__trigger"));
    expect(view.container.querySelector(".pia-widget__body")).toBeNull();
    expect(view.container.querySelector(".pia-widget__count")?.textContent).toBe("4 lines");
    expect(view.platform.store.getState().local.expanded["widget:deploy-plan"]).toBe(false);
  });

  it("renders nothing without widgets for the placement", () => {
    const view = mount(<Widgets placement="aboveEditor" />, { statuses: {}, widgets: [] });
    expect(view.container.innerHTML).toBe("");
  });
});

describe("StatusStrip", () => {
  it("shows one chip per key, in key order, with ANSI colors", () => {
    const view = mount(<StatusStrip />);
    const chips = [...view.container.querySelectorAll(".pia-status-chip")];
    expect(chips.map((chip) => chip.getAttribute("data-key"))).toEqual(["deploy", "lint"]);
    expect(chips.map((chip) => chip.textContent)).toEqual(["deploying", "lint ok"]);
    expect(chips[0]?.querySelector(".pia-ansi-fg-green")).not.toBeNull();
    expect(view.container.querySelector("ul")?.getAttribute("aria-label")).toBe("Extension status");
  });

  it("follows status changes and renders nothing when empty", () => {
    const view = mount(<StatusStrip />);
    view.emit({
      type: "deltas",
      sessionKey: "t",
      from: 0,
      to: 1,
      deltas: [{ t: "set", key: "ext", value: { statuses: { lint: "lint: 2 errors" }, widgets: [] } }],
    });
    expect(view.container.textContent).toBe("lint: 2 errors");
    view.emit({
      type: "deltas",
      sessionKey: "t",
      from: 1,
      to: 2,
      deltas: [{ t: "set", key: "ext", value: { statuses: {}, widgets: [] } }],
    });
    expect(view.container.innerHTML).toBe("");
  });
});
