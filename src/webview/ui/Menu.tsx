import { Menu as BaseMenu } from "@base-ui/react/menu";
import type { ComponentProps, ReactNode } from "react";
import type { Chord } from "../platform/keys";
import { Codicon, type CodiconName } from "./Codicon";
import { cx, mergeClassName } from "./cx";
import { Kbd } from "./Kbd";
import "./popup.css";

type Side = "top" | "bottom" | "left" | "right";
type Align = "start" | "center" | "end";

export interface MenuPopupProps extends ComponentProps<typeof BaseMenu.Popup> {
  side?: Side;
  align?: Align;
  sideOffset?: number;
}

/** Portal + positioner + styled popup. Put `Menu.Item`s inside. */
function MenuPopup({ side = "bottom", align = "start", sideOffset = 4, className, ...rest }: MenuPopupProps) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner side={side} align={align} sideOffset={sideOffset} className="pia-popup-positioner">
        <BaseMenu.Popup className={mergeClassName(cx("pia-popup", "pia-menu"), className)} {...rest} />
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

interface ItemContentProps {
  icon?: CodiconName | undefined;
  /** Second line, for example the explanation of a mode. */
  description?: ReactNode;
  shortcut?: Chord | undefined;
  children?: ReactNode;
}

function ItemContent({ icon, description, shortcut, children }: ItemContentProps) {
  return (
    <>
      <Codicon name={icon ?? "blank"} className="pia-menu__icon" />
      <span className="pia-menu__text">
        <span className="pia-menu__label">{children}</span>
        {description && <span className="pia-menu__description">{description}</span>}
      </span>
      {shortcut && <Kbd chord={shortcut} className="pia-menu__kbd" />}
    </>
  );
}

export type MenuItemProps = Omit<ComponentProps<typeof BaseMenu.Item>, "children"> & ItemContentProps;

function MenuItem({ icon, description, shortcut, children, className, ...rest }: MenuItemProps) {
  return (
    <BaseMenu.Item className={mergeClassName("pia-menu__item", className)} {...rest}>
      <ItemContent icon={icon} description={description} shortcut={shortcut}>
        {children}
      </ItemContent>
    </BaseMenu.Item>
  );
}

export type MenuRadioItemProps = Omit<ComponentProps<typeof BaseMenu.RadioItem>, "children"> &
  Omit<ItemContentProps, "icon">;

/** A choice in a `Menu.RadioGroup`; the selected one shows a check mark (and `aria-checked`). */
function MenuRadioItem({ description, shortcut, children, className, ...rest }: MenuRadioItemProps) {
  return (
    <BaseMenu.RadioItem className={mergeClassName("pia-menu__item", className)} {...rest}>
      <BaseMenu.RadioItemIndicator keepMounted className="pia-menu__check">
        <Codicon name="check" />
      </BaseMenu.RadioItemIndicator>
      <span className="pia-menu__text">
        <span className="pia-menu__label">{children}</span>
        {description && <span className="pia-menu__description">{description}</span>}
      </span>
      {shortcut && <Kbd chord={shortcut} className="pia-menu__kbd" />}
    </BaseMenu.RadioItem>
  );
}

export type MenuCheckboxItemProps = Omit<ComponentProps<typeof BaseMenu.CheckboxItem>, "children"> &
  Omit<ItemContentProps, "icon">;

function MenuCheckboxItem({ description, shortcut, children, className, ...rest }: MenuCheckboxItemProps) {
  return (
    <BaseMenu.CheckboxItem className={mergeClassName("pia-menu__item", className)} {...rest}>
      <BaseMenu.CheckboxItemIndicator keepMounted className="pia-menu__check">
        <Codicon name="check" />
      </BaseMenu.CheckboxItemIndicator>
      <span className="pia-menu__text">
        <span className="pia-menu__label">{children}</span>
        {description && <span className="pia-menu__description">{description}</span>}
      </span>
      {shortcut && <Kbd chord={shortcut} className="pia-menu__kbd" />}
    </BaseMenu.CheckboxItem>
  );
}

function MenuSeparator() {
  return <BaseMenu.Separator className="pia-menu__separator" />;
}

function MenuGroupLabel(props: ComponentProps<typeof BaseMenu.GroupLabel>) {
  return <BaseMenu.GroupLabel className="pia-menu__group-label" {...props} />;
}

/**
 * Dropdown menus on `@base-ui/react/menu`: roving focus, typeahead, Esc to close, focus returns to the trigger.
 *
 *   <Menu.Root>
 *     <Menu.Trigger render={<IconButton icon="ellipsis" label={l10n.t("More actions")} />} />
 *     <Menu.Popup>
 *       <Menu.Item icon="copy" onClick={copy}>{l10n.t("Copy")}</Menu.Item>
 *       <Menu.Separator />
 *       <Menu.RadioGroup value={mode} onValueChange={setMode}>
 *         <Menu.RadioItem value="ask" description={l10n.t("Confirm edits")}>{l10n.t("Ask")}</Menu.RadioItem>
 *       </Menu.RadioGroup>
 *     </Menu.Popup>
 *   </Menu.Root>
 */
export const Menu = {
  Root: BaseMenu.Root,
  Trigger: BaseMenu.Trigger,
  Popup: MenuPopup,
  Item: MenuItem,
  RadioGroup: BaseMenu.RadioGroup,
  RadioItem: MenuRadioItem,
  CheckboxItem: MenuCheckboxItem,
  Separator: MenuSeparator,
  Group: BaseMenu.Group,
  GroupLabel: MenuGroupLabel,
  SubmenuRoot: BaseMenu.SubmenuRoot,
  SubmenuTrigger: BaseMenu.SubmenuTrigger,
};
