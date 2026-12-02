// DOM helpers for lane 8's component tests (happy-dom). Not imported by production code.

import { act } from "react";

export const KEYS = {
  one: { key: "1", code: "Digit1" },
  two: { key: "2", code: "Digit2" },
  three: { key: "3", code: "Digit3" },
  shiftThree: { key: "#", code: "Digit3", shiftKey: true },
  enter: { key: "Enter", code: "Enter", keyCode: 13 },
  modEnter: { key: "Enter", code: "Enter", keyCode: 13, metaKey: true },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  shiftTab: { key: "Tab", code: "Tab", keyCode: 9, shiftKey: true },
  d: { key: "d", code: "KeyD" },
  j: { key: "j", code: "KeyJ" },
  k: { key: "k", code: "KeyK" },
  a: { key: "a", code: "KeyA" },
} satisfies Record<string, KeyboardEventInit>;

/** Dispatches a bubbling, cancelable keydown on `target` inside `act`. Returns the event (check defaultPrevented). */
export function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** Sets a controlled field's value the way typing does, so React's onChange fires. */
export function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function composition(field: Element, type: "compositionstart" | "compositionend"): void {
  act(() => {
    field.dispatchEvent(new CompositionEvent(type, { bubbles: true, data: "" }));
  });
}

export function click(element: Element | null | undefined): void {
  if (!element) throw new Error("click: no element");
  act(() => {
    (element as HTMLElement).click();
  });
}

export function focus(element: Element | null | undefined): void {
  if (!element) throw new Error("focus: no element");
  act(() => {
    (element as HTMLElement).focus();
  });
}

/** A button (or any element) whose text includes `text`, searched under `root`. */
export function byText<T extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
  text: string,
): T | undefined {
  return [...root.querySelectorAll<T>(selector)].find((el) => el.textContent?.includes(text));
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
