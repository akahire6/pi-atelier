// Test utilities for the settings view (Vitest + happy-dom), shaped like platform/testing's `renderWithStore`.
//
//   const view = renderSettings(fullSnapshot(), { tab: "web" });
//   click(view.button("Test search"));
//   expect(view.host.lastIntent("web.test")?.payload).toEqual({ provider: "brave" });
//   await view.reply("web.test", { result });
//   view.unmount();

import type {
  SettingsError,
  SettingsHostMsg,
  SettingsIntentName,
  SettingsIntentResponse,
  SettingsSnapshot,
  SettingsTab,
} from "@shared/protocol/settings";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SettingsApp } from "./App";
import { createSettingsClient, type Drafts, type SettingsClient } from "./client";
import { MemorySettingsHost } from "./host";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface RenderOptions {
  tab?: SettingsTab;
  drafts?: Drafts;
  /** Something other than the whole app. */
  ui?: ReactNode;
}

export interface RenderedSettings {
  container: HTMLElement;
  host: MemorySettingsHost;
  client: SettingsClient;
  emit(message: SettingsHostMsg): void;
  /** Answers the latest request of an intent. */
  reply<K extends SettingsIntentName>(name: K, data: SettingsIntentResponse<K>): Promise<void>;
  fail(name: SettingsIntentName, error: SettingsError): Promise<void>;
  /** Lets pending promises (and the effects they cause) run. */
  settle(): Promise<void>;
  /** The first button whose text or accessible name is `text` (else contains it). */
  button(text: string): HTMLButtonElement;
  text(): string;
  unmount(): void;
}

export function renderSettings(snapshot: SettingsSnapshot | null, options: RenderOptions = {}): RenderedSettings {
  const host = new MemorySettingsHost();
  if (options.tab || options.drafts) {
    host.setState({
      v: 1,
      tab: options.tab ?? "models",
      drafts: options.drafts ?? { models: {}, mcp: {} },
    });
  }
  const client = createSettingsClient({ host, autoDismiss: false, idPrefix: "t" });
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = createRoot(container);
  act(() => {
    root?.render(options.ui ?? <SettingsApp client={client} />);
  });
  act(() => client.start());
  if (snapshot) act(() => host.emit({ type: "snapshot", snapshot }));

  const settle = async () => {
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  };
  const answer = async (name: SettingsIntentName, message: (reqId: string) => SettingsHostMsg) => {
    const intent = host.lastIntent(name);
    if (!intent) throw new Error(`no ${name} request`);
    await act(async () => {
      host.emit(message(intent.reqId));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  };
  return {
    container,
    host,
    client,
    emit: (message) => act(() => host.emit(message)),
    reply: (name, data) => answer(name, (reqId) => ({ type: "reply", reqId, name, ok: true, data }) as SettingsHostMsg),
    fail: (name, error) => answer(name, (reqId) => ({ type: "reply", reqId, name, ok: false, error })),
    settle,
    button(text) {
      const buttons = [...container.querySelectorAll("button")];
      const name = (b: HTMLButtonElement) => [(b.textContent ?? "").trim(), b.getAttribute("aria-label") ?? ""];
      const found =
        buttons.find((b) => name(b).includes(text)) ?? buttons.find((b) => name(b).some((n) => n.includes(text)));
      if (!found) throw new Error(`no button "${text}"`);
      return found;
    },
    text: () => container.textContent ?? "",
    unmount() {
      act(() => root?.unmount());
      root = null;
      client.dispose();
      container.remove();
    },
  };
}

export function click(element: Element | null | undefined): void {
  if (!element) throw new Error("nothing to click");
  act(() => {
    (element as HTMLElement).click();
  });
}

/** Sets an input's value the way React notices (the native setter, then an input event). */
export function type(element: Element | null | undefined, value: string): void {
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) throw new Error("not an input");
  const proto = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function submit(form: Element | null | undefined): void {
  if (!(form instanceof HTMLFormElement)) throw new Error("not a form");
  act(() => {
    form.requestSubmit();
  });
}

/** Picks an option of a native select. */
export function choose(element: Element | null | undefined, value: string): void {
  if (!(element instanceof HTMLSelectElement)) throw new Error("not a select");
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
