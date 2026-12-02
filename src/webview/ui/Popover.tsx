import { Popover as BasePopover } from "@base-ui/react/popover";
import type { ComponentProps } from "react";
import { cx, mergeClassName } from "./cx";
import "./popup.css";

type Side = "top" | "bottom" | "left" | "right";
type Align = "start" | "center" | "end";

export interface PopoverPopupProps extends ComponentProps<typeof BasePopover.Popup> {
  side?: Side;
  align?: Align;
  sideOffset?: number;
}

function PopoverPopup({ side = "top", align = "center", sideOffset = 6, className, ...rest }: PopoverPopupProps) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner side={side} align={align} sideOffset={sideOffset} className="pia-popup-positioner">
        <BasePopover.Popup className={mergeClassName(cx("pia-popup", "pia-popover"), className)} {...rest} />
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}

function PopoverTitle(props: ComponentProps<typeof BasePopover.Title>) {
  return <BasePopover.Title className="pia-popover__title" {...props} />;
}

function PopoverDescription(props: ComponentProps<typeof BasePopover.Description>) {
  return <BasePopover.Description className="pia-popover__description" {...props} />;
}

/**
 * A popup anchored to a trigger, for content the user opens on purpose (the context meter's details, a rule list).
 * Focus moves into it, Esc closes it, focus returns to the trigger.
 *
 *   <Popover.Root>
 *     <Popover.Trigger render={<Button size="sm">{label}</Button>} />
 *     <Popover.Popup side="top">
 *       <Popover.Title>{l10n.t("Context")}</Popover.Title>
 *       …
 *     </Popover.Popup>
 *   </Popover.Root>
 */
export const Popover = {
  Root: BasePopover.Root,
  Trigger: BasePopover.Trigger,
  Popup: PopoverPopup,
  Title: PopoverTitle,
  Description: PopoverDescription,
  Close: BasePopover.Close,
};
