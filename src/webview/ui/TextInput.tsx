import type { ComponentPropsWithRef } from "react";
import { cx } from "./cx";
import "./misc.css";

/** A single-line text field styled like VS Code's inputs. Give it a label (`aria-label` or a `<label>`). */
export function TextInput({ className, type = "text", ...rest }: ComponentPropsWithRef<"input">) {
  return <input type={type} className={cx("pia-input", className)} {...rest} />;
}

/** A multi-line text field styled like VS Code's inputs (not the composer: that one is lane 7's). */
export function TextArea({ className, ...rest }: ComponentPropsWithRef<"textarea">) {
  return <textarea className={cx("pia-input", className)} {...rest} />;
}
