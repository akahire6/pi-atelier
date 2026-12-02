import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";
import type { Chord } from "../platform/keys";
import { Kbd } from "./Kbd";
import "./popup.css";

export interface TooltipProps {
  /** Short, non-essential text. Anything the user must know belongs in visible text, not a tooltip. */
  content: ReactNode;
  shortcut?: Chord;
  side?: "top" | "bottom" | "left" | "right";
  /** The trigger. Must accept and spread props and a ref (any element, `Button`, `IconButton`). */
  children: ReactElement;
  disabled?: boolean;
  /** Hover delay in ms. Default 500, like VS Code's hovers. */
  delay?: number;
}

/**
 * A hover / focus hint. Shown on keyboard focus too. It does not name the control for screen readers: an
 * icon-only control still needs its own `aria-label` (IconButton does that).
 */
export function Tooltip({ content, shortcut, side = "top", children, disabled, delay = 500 }: TooltipProps) {
  return (
    <BaseTooltip.Root {...(disabled === undefined ? {} : { disabled })}>
      <BaseTooltip.Trigger render={children} delay={delay} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="pia-popup-positioner">
          <BaseTooltip.Popup className="pia-popup pia-tooltip">
            <span>{content}</span>
            {shortcut && <Kbd chord={shortcut} />}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}

/** Groups tooltips so that moving between triggers shows the next one instantly. Mounted once by the App. */
export const TooltipProvider = BaseTooltip.Provider;
