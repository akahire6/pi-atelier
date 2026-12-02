import "@vscode/codicons/dist/codicon.css";
import type { ComponentPropsWithRef } from "react";
import { cx } from "./cx";

/**
 * A codicon name without the `codicon-` prefix, for example `"check"`, `"loading"`, `"chevron-right"`.
 * Browse them in node_modules/@vscode/codicons/dist/codicon.html.
 */
export type CodiconName = string;

export interface CodiconProps extends Omit<ComponentPropsWithRef<"span">, "children"> {
  name: CodiconName;
  /** Accessible name. Without it the icon is decorative (`aria-hidden`). */
  label?: string;
  /** Rotate (only `loading`, `sync` and `gear` have the spin modifier). Stops under reduced motion. */
  spin?: boolean;
}

export function Codicon({ name, label, spin, className, ...rest }: CodiconProps) {
  const a11y = label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true as const };
  return (
    <span
      className={cx("codicon", `codicon-${name}`, spin && "codicon-modifier-spin", "pia-codicon", className)}
      {...a11y}
      {...rest}
    />
  );
}
