import * as l10n from "@vscode/l10n";
import { type ReactNode, useId } from "react";
import { IconButton } from "./Button";
import { Codicon, type CodiconName } from "./Codicon";
import { cx } from "./cx";
import { Spinner } from "./Spinner";
import "./feedback.css";

export type BannerTone = "info" | "warning" | "error" | "neutral";

export interface BannerProps {
  tone?: BannerTone;
  /** Defaults by tone (info / warning / error). */
  icon?: CodiconName;
  /** Shows a spinner instead of the icon (starting, reconnecting). */
  busy?: boolean;
  title: ReactNode;
  children?: ReactNode;
  /** Buttons, usually `<Button size="sm">`. */
  actions?: ReactNode;
  /** Shows a close button. */
  onDismiss?: () => void;
  className?: string;
  /**
   * `status` (default) announces politely when it appears; `alert` interrupts (errors that block work);
   * `none` for banners that are part of the static layout.
   */
  live?: "status" | "alert" | "none";
}

const DEFAULT_ICON: Record<BannerTone, CodiconName> = {
  info: "info",
  warning: "warning",
  error: "error",
  neutral: "info",
};

/** An inline message above the composer or at the top of a region (server down, untrusted, reconnecting). */
export function Banner({
  tone = "info",
  icon,
  busy,
  title,
  children,
  actions,
  onDismiss,
  className,
  live = "status",
}: BannerProps) {
  const titleId = useId();
  const role = live === "none" ? undefined : live;
  return (
    <div
      className={cx("pia-banner", className)}
      data-tone={tone}
      {...(role ? { role, "aria-labelledby": titleId } : {})}
    >
      {busy ? (
        <Spinner className="pia-banner__icon" />
      ) : (
        <Codicon name={icon ?? DEFAULT_ICON[tone]} className="pia-banner__icon" />
      )}
      <div className="pia-banner__main">
        <div id={titleId} className="pia-banner__title">
          {title}
        </div>
        {children !== undefined && <div className="pia-banner__body">{children}</div>}
        {actions && <div className="pia-banner__actions">{actions}</div>}
      </div>
      {onDismiss && <IconButton icon="close" label={l10n.t("Dismiss")} tooltip={false} onClick={onDismiss} />}
    </div>
  );
}

export interface EmptyStateProps {
  icon?: CodiconName;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/** A full-panel state (onboarding, nothing to show). The title is a heading so screen readers can jump to it. */
export function EmptyState({ icon, title, children, actions, className }: EmptyStateProps) {
  const titleId = useId();
  return (
    <section className={cx("pia-empty", className)} aria-labelledby={titleId}>
      {icon && <Codicon name={icon} className="pia-empty__icon" />}
      <h2 id={titleId} className="pia-empty__title">
        {title}
      </h2>
      {children !== undefined && <div className="pia-empty__body">{children}</div>}
      {actions && <div className="pia-empty__actions">{actions}</div>}
    </section>
  );
}
