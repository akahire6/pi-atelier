import type { ComponentPropsWithRef } from "react";
import type { Chord } from "../platform/keys";
import { Codicon, type CodiconName } from "./Codicon";
import { cx } from "./cx";
import { Kbd } from "./Kbd";
import { Spinner } from "./Spinner";
import { Tooltip } from "./Tooltip";
import "./button.css";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ComponentPropsWithRef<"button"> {
  /** primary — the one main action; secondary — other actions; ghost — toolbar-like; danger — destructive. */
  variant?: ButtonVariant;
  size?: "md" | "sm";
  icon?: CodiconName;
  /** Shows a spinner instead of the icon and sets `aria-busy`. */
  busy?: boolean;
  /** A shortcut hint rendered after the label (`"1"`, `"mod+enter"`). It does not bind the key. */
  shortcut?: Chord;
}

/** A text button. `type="button"` by default. Spreads props and the ref, so it can be a Menu/Popover trigger. */
export function Button({
  variant = "secondary",
  size = "md",
  icon,
  busy,
  shortcut,
  className,
  children,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx("pia-button", className)}
      data-variant={variant}
      data-size={size}
      {...(busy ? { "aria-busy": true } : {})}
      {...rest}
    >
      {busy ? <Spinner /> : icon ? <Codicon name={icon} /> : null}
      {children !== undefined && children !== null && <span className="pia-button__label">{children}</span>}
      {shortcut && <Kbd chord={shortcut} className="pia-button__kbd" />}
    </button>
  );
}

export interface IconButtonProps extends Omit<ComponentPropsWithRef<"button">, "children"> {
  icon: CodiconName;
  /** Accessible name, also used as the tooltip. Required: icon-only controls must be named. */
  label: string;
  /** Tooltip text when it should differ from `label`, or false for none. */
  tooltip?: string | false;
  shortcut?: Chord;
  variant?: "ghost" | "primary" | "danger";
  size?: "md" | "sm";
  /** Toggle buttons: sets `aria-pressed`. */
  pressed?: boolean;
  busy?: boolean;
}

/** An icon-only button with an accessible name and a tooltip. */
export function IconButton({
  icon,
  label,
  tooltip,
  shortcut,
  variant = "ghost",
  size = "sm",
  pressed,
  busy,
  className,
  type = "button",
  ...rest
}: IconButtonProps) {
  const button = (
    <button
      type={type}
      aria-label={label}
      className={cx("pia-icon-button", className)}
      data-variant={variant}
      data-size={size}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      {...(busy ? { "aria-busy": true } : {})}
      {...rest}
    >
      {busy ? <Spinner /> : <Codicon name={icon} />}
    </button>
  );
  if (tooltip === false) return button;
  return (
    <Tooltip content={tooltip ?? label} {...(shortcut ? { shortcut } : {})}>
      {button}
    </Tooltip>
  );
}
