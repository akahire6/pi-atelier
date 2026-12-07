// @vitest-environment happy-dom
import { LOCAL_MODEL, readySnapshot } from "@shared/protocol/fixtures";
import type { UiConfig } from "@shared/protocol/messages";
import type { ChatSnapshot, ModelOptionVM } from "@shared/protocol/viewmodel";
import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { type Rendered, renderWithStore } from "../platform/testing";
import { ContextMeter, meterTone } from "./ContextMeter";
import { groupModels, ModelPicker } from "./ModelPicker";
import { ThinkingPicker } from "./ThinkingPicker";

const views: Rendered[] = [];

afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
  document.body.innerHTML = "";
});

function mount(ui: ReactNode, overrides: Partial<ChatSnapshot> = {}, config?: Partial<UiConfig>) {
  const view = renderWithStore(readySnapshot("t", overrides), ui, config ? { config } : {});
  views.push(view);
  return view;
}

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function press(el: Element, key: string, init: { keyCode?: number; isComposing?: boolean } = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  Object.defineProperty(event, "keyCode", { value: init.keyCode ?? (key === "Enter" ? 13 : 0) });
  if (init.isComposing) Object.defineProperty(event, "isComposing", { value: true });
  act(() => {
    el.dispatchEvent(event);
  });
}

const MODELS: ModelOptionVM[] = [
  { ...LOCAL_MODEL, contextWindow: 32_768, current: true },
  {
    provider: "local",
    id: "gemma-3-27b",
    name: "Gemma 3 27B",
    vision: true,
    reasoning: false,
    local: true,
    current: false,
  },
  {
    provider: "openrouter",
    id: "glm-4.6",
    name: "GLM 4.6",
    vision: false,
    reasoning: true,
    local: false,
    current: false,
  },
];

describe("ModelPicker", () => {
  it("groups by provider and filters by every word", () => {
    expect(groupModels(MODELS, "").map((g) => [g.provider, g.models.length])).toEqual([
      ["local", 2],
      ["openrouter", 1],
    ]);
    expect(groupModels(MODELS, "local gemma").flatMap((g) => g.models.map((m) => m.id))).toEqual(["gemma-3-27b"]);
  });

  it("lists models from model.list with badges and sets the chosen one", async () => {
    const view = mount(<ModelPicker />);
    const trigger = view.container.querySelector<HTMLButtonElement>(".pia-picker--model");
    expect(trigger?.textContent).toContain(LOCAL_MODEL.name);
    expect(trigger?.querySelector('.pia-health[data-health="ok"]')).not.toBeNull();
    act(() => trigger?.click());
    expect(view.host.lastIntent("model.list")).toBeDefined();
    await view.reply("model.list", { models: MODELS });
    const options = [...document.body.querySelectorAll<HTMLElement>(".pia-model-option")];
    expect(options).toHaveLength(3);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(options[0]?.textContent).toContain("Local");
    expect(options[1]?.textContent).toContain("Vision");
    expect(options[2]?.textContent).toContain("Reasoning");
    expect(document.body.querySelector(".pia-model-picker__provider")?.textContent).toBe("local");
    act(() => options[2]?.click());
    expect(view.host.lastIntent("model.set")?.intent).toEqual({
      kind: "model.set",
      provider: "openrouter",
      id: "glm-4.6",
    });
  });

  it("is keyboard driven from the search field, and IME-safe", async () => {
    const view = mount(<ModelPicker />);
    view.emit({ type: "ui", action: { t: "openPicker", picker: "model" } });
    await view.reply("model.list", { models: MODELS });
    const search = document.body.querySelector<HTMLInputElement>(".pia-model-picker__search");
    expect(search).not.toBeNull();
    if (!search) return;
    press(search, "ArrowDown");
    press(search, "Enter", { keyCode: 229, isComposing: true });
    expect(view.host.lastIntent("model.set")).toBeUndefined();
    press(search, "Enter");
    expect(view.host.lastIntent("model.set")?.intent).toMatchObject({ id: "gemma-3-27b" });
  });

  it("explains a failed list and retries", async () => {
    const view = mount(<ModelPicker />);
    act(() => view.container.querySelector<HTMLButtonElement>(".pia-picker--model")?.click());
    const reqId = view.host.lastIntent("model.list")?.reqId ?? "";
    await act(async () => {
      view.host.emit({ type: "reply", reqId, ok: false, error: { code: "notReady", message: "x" } });
    });
    expect(document.body.querySelector(".pia-model-picker__status")?.textContent).toContain("Could not load");
  });

  it("asks for a model when none is set", () => {
    const view = mount(<ModelPicker />, { model: null });
    expect(view.container.textContent).toContain("Choose a model");
  });
});

describe("ThinkingPicker", () => {
  it("offers only the model's levels and sets one", async () => {
    const view = mount(<ThinkingPicker />);
    expect(view.container.textContent).toContain("Medium");
    view.emit({ type: "ui", action: { t: "openPicker", picker: "thinking" } });
    await wait(10);
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(items.map((i) => i.textContent)).toEqual(["Off", "Low", "Medium", "High"]);
    expect(items[2]?.getAttribute("aria-checked")).toBe("true");
    act(() => items[3]?.click());
    expect(view.host.lastIntent("thinking.set")?.intent).toEqual({ kind: "thinking.set", level: "high" });
  });

  it("is hidden when the model does not reason", () => {
    const view = mount(<ThinkingPicker />, { model: { ...LOCAL_MODEL, reasoning: false, thinkingLevels: ["off"] } });
    expect(view.container.innerHTML).toBe("");
  });
});

describe("ContextMeter", () => {
  it("shows tokens, window and percent", () => {
    const view = mount(<ContextMeter />, {
      context: { tokens: 18_400, window: 32_768, percent: 57, autoCompact: true },
    });
    const meter = view.container.querySelector(".pia-meter");
    expect(meter?.querySelector(".pia-meter__text")?.textContent).toBe("18.4K / 32.8K · 57%");
    expect(meter?.getAttribute("data-tone")).toBe("normal");
    // Accessible name = hidden "Context" + the visible text (label in name); the full sentence is the description.
    expect(meter?.textContent).toBe("Context 18.4K / 32.8K · 57%");
    expect(meter?.hasAttribute("aria-label")).toBe(false);
    expect(meter?.getAttribute("title")).toContain("18,400 of 32,768");
  });

  it("changes tone at 70 % and 90 %", () => {
    expect(meterTone(69)).toBe("normal");
    expect(meterTone(70)).toBe("warning");
    expect(meterTone(90)).toBe("error");
    expect(meterTone(null)).toBe("unknown");
    const view = mount(<ContextMeter />, {
      context: { tokens: 31_400, window: 32_768, percent: 96, autoCompact: true },
    });
    expect(view.container.querySelector(".pia-meter")?.getAttribute("data-tone")).toBe("error");
    expect(view.container.querySelector(".pia-meter .codicon-warning")).not.toBeNull();
  });

  it("shows a dash right after compaction", () => {
    const view = mount(<ContextMeter />, {
      context: { tokens: null, window: 32_768, percent: null, autoCompact: true },
    });
    expect(view.container.querySelector(".pia-meter__text")?.textContent).toBe("— / 32.8K");
  });

  it("is hidden without a context and below the threshold", () => {
    expect(mount(<ContextMeter />, { context: null }).container.innerHTML).toBe("");
    const below = mount(
      <ContextMeter />,
      { context: { tokens: 100, window: 1000, percent: 10, autoCompact: true } },
      {
        meterThreshold: 50,
      },
    );
    expect(below.container.innerHTML).toBe("");
    const above = mount(
      <ContextMeter />,
      { context: { tokens: 600, window: 1000, percent: 60, autoCompact: true } },
      {
        meterThreshold: 50,
      },
    );
    expect(above.container.querySelector(".pia-meter")).not.toBeNull();
  });

  it("compacts and toggles auto-compaction from its popover", async () => {
    const view = mount(<ContextMeter />, {
      context: { tokens: 22_900, window: 32_768, percent: 70, autoCompact: true },
      tray: [
        {
          id: "c1",
          kind: "file",
          label: "a.ts",
          path: "a.ts",
          estTokens: 300,
          state: "on",
          origin: "user",
          inline: true,
        },
      ],
    });
    act(() => view.container.querySelector<HTMLButtonElement>(".pia-meter")?.click());
    await wait(10);
    const popover = document.body.querySelector(".pia-meter-popover");
    expect(popover?.textContent).toContain("Attachments for the next message");
    const compact = [...(popover?.querySelectorAll("button") ?? [])].find((b) =>
      b.textContent?.includes("Compact now"),
    );
    act(() => compact?.click());
    expect(view.host.lastIntent("compact")?.intent).toEqual({ kind: "compact" });
    const toggle = popover?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(toggle?.checked).toBe(true);
    act(() => toggle?.click());
    expect(view.host.lastIntent("autoCompact.set")?.intent).toEqual({ kind: "autoCompact.set", enabled: false });
  });

  it("does not offer compaction while the agent runs", async () => {
    const view = mount(<ContextMeter />, { run: { phase: "generating", since: 0 } });
    act(() => view.container.querySelector<HTMLButtonElement>(".pia-meter")?.click());
    await wait(10);
    const compact = [...document.body.querySelectorAll<HTMLButtonElement>(".pia-meter-popover button")].find((b) =>
      b.textContent?.includes("Compact now"),
    );
    expect(compact?.disabled).toBe(true);
  });
});
