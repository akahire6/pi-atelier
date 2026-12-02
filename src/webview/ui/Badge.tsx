import type { ComponentPropsWithRef } from "react";
import { Codicon, type CodiconName } from "./Codicon";
import { cx } from "./cx";
import "./misc.css";

export type BadgeTone = "neutral" | "outline" | "info" | "warning" | "error" | "success";

export interface BadgeProps extends ComponentPropsWithRef<"span"> {
  tone?: BadgeTone;
  /** Badges never rely on color alone: give them text, or an icon plus text. */
  icon?: CodiconName;
}

/** A small label: counts, states ("waiting for approval"), markers ("external content"). */
export function Badge({ tone = "neutral", icon, className, children, ...rest }: BadgeProps) {
  return (
    <span className={cx("pia-badge", className)} data-tone={tone} {...rest}>
      {icon && <Codicon name={icon} />}
      {children}
    </span>
  );
}
