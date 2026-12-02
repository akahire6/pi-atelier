// A listbox that floats at the caret (the `@` mention and `/` command popups), positioned with @floating-ui/dom.
//
// Focus never leaves the textarea: the textarea owns the keys (arrows, Enter, Tab, Esc, all behind the IME guard)
// and points at the active option with `aria-activedescendant`. The popup is rendered in a portal on <body>, like
// the UI kit's popups, so the scrolling bottom region does not clip it; `.pia-popup` carries the theme tokens.

import { autoUpdate, computePosition, flip, offset, shift, size } from "@floating-ui/dom";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { cx } from "../ui";

export interface SuggestPopupProps<T> {
  /** Id of the listbox; options get `<id>-<index>`. */
  id: string;
  /** Accessible name of the listbox. */
  label: string;
  /** Zero-width element at the trigger position (in the highlight underlay), or null while not laid out. */
  anchor: HTMLElement | null;
  /** The textarea, for scroll / resize tracking. */
  context: HTMLElement | null;
  items: readonly T[];
  activeIndex: number;
  itemKey(item: T, index: number): string;
  renderItem(item: T, active: boolean): ReactNode;
  /** Dimmed options (still selectable: their action explains why they cannot run here). */
  isDimmed?(item: T): boolean;
  onActiveChange(index: number): void;
  onPick(index: number): void;
  /** Shown instead of (or above) the options: "Searching…", "No matches", an error. */
  status?: ReactNode;
  footer?: ReactNode;
}

export function optionId(listId: string, index: number): string {
  return `${listId}-${index}`;
}

export function SuggestPopup<T>({
  id,
  label,
  anchor,
  context,
  items,
  activeIndex,
  itemKey,
  renderItem,
  isDimmed,
  onActiveChange,
  onPick,
  status,
  footer,
}: SuggestPopupProps<T>) {
  const floating = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  // Position at the anchor and follow scrolling / resizing while open.
  useLayoutEffect(() => {
    const el = floating.current;
    if (!el || !anchor) return;
    const reference = {
      getBoundingClientRect: () => anchor.getBoundingClientRect(),
      ...(context ? { contextElement: context } : {}),
    };
    const update = () => {
      void computePosition(reference, el, {
        strategy: "fixed",
        placement: "top-start",
        middleware: [
          offset(4),
          flip({ fallbackPlacements: ["bottom-start"], padding: 8 }),
          shift({ padding: 8 }),
          size({
            padding: 8,
            apply({ availableHeight, availableWidth }) {
              el.style.maxHeight = `${Math.max(96, Math.min(320, availableHeight))}px`;
              el.style.maxWidth = `${Math.max(200, Math.min(460, availableWidth))}px`;
            },
          }),
        ],
      })
        .then(({ x, y }) => {
          el.style.left = `${x}px`;
          el.style.top = `${y}px`;
          el.style.visibility = "visible";
        })
        .catch(() => {
          el.style.visibility = "visible";
        });
    };
    update();
    return autoUpdate(reference, el, update, {
      elementResize: typeof ResizeObserver !== "undefined",
      layoutShift: typeof IntersectionObserver !== "undefined",
    });
  });

  // Keep the active option visible.
  useLayoutEffect(() => {
    const option = list.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    option?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  const popup = (
    // biome-ignore lint/a11y/noStaticElementInteractions: only keeps the caret in the textarea when the popup is clicked
    <div
      ref={floating}
      className="pia-popup pia-suggest"
      style={{ position: "fixed", left: 0, top: 0, visibility: anchor ? "hidden" : "visible" }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {status && <div className="pia-suggest__status">{status}</div>}
      <div ref={list} id={id} role="listbox" aria-label={label} className="pia-suggest__list">
        {items.map((item, index) => {
          const active = index === activeIndex;
          return (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the textarea handles the keys (aria-activedescendant)
            <div
              key={itemKey(item, index)}
              id={optionId(id, index)}
              role="option"
              tabIndex={-1}
              aria-selected={active}
              data-index={index}
              className={cx("pia-suggest__option", isDimmed?.(item) && "is-dimmed")}
              {...(active ? { "data-active": "" } : {})}
              onMouseMove={() => {
                if (!active) onActiveChange(index);
              }}
              onClick={() => onPick(index)}
            >
              {renderItem(item, active)}
            </div>
          );
        })}
      </div>
      {footer && <div className="pia-suggest__footer">{footer}</div>}
    </div>
  );
  return typeof document === "undefined" ? null : createPortal(popup, document.body);
}
