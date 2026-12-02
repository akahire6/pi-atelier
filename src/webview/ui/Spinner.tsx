import { Codicon } from "./Codicon";
import { cx } from "./cx";
import "./misc.css";

export interface SpinnerProps {
  /** Accessible name ("Loading"). Without it the spinner is decorative; put the status in text next to it. */
  label?: string;
  className?: string;
}

/** The codicon loading spinner. It stops rotating under reduced motion but stays visible. */
export function Spinner({ label, className }: SpinnerProps) {
  return (
    <span className={cx("pia-spinner", className)}>
      <Codicon name="loading" spin {...(label ? { label } : {})} />
    </span>
  );
}
