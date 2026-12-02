import * as l10n from "@vscode/l10n";
import { useCallback, useEffect, useState } from "react";
import { useStore } from "zustand";
import { usePlatform } from "../platform/react";
import type { ToastItem } from "../platform/toasts";
import { Button, IconButton } from "./Button";
import { Codicon } from "./Codicon";
import "./feedback.css";

/** How long an info toast stays when the pointer and focus are elsewhere. */
export const TOAST_TIMEOUT_MS = 6000;

const ICONS = { info: "info", warning: "warning", error: "error" } as const;

function ToastView({ toast, onDismiss }: { toast: ToastItem; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false);
  const dismiss = useCallback(() => onDismiss(toast.id), [onDismiss, toast.id]);

  useEffect(() => {
    if (toast.sticky || paused) return;
    const timer = setTimeout(dismiss, TOAST_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [toast.sticky, paused, dismiss]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hover only pauses the timeout; focus does the same for keyboard users
    <div
      className="pia-toast"
      data-level={toast.level}
      role={toast.level === "error" ? "alert" : "status"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Codicon name={ICONS[toast.level]} className="pia-toast__icon" />
      <div className="pia-toast__body">
        <div className="pia-toast__title">{toast.title}</div>
        {toast.detail && <div className="pia-toast__detail">{toast.detail}</div>}
      </div>
      <div className="pia-toast__actions">
        {toast.action && (
          <Button
            size="sm"
            onClick={() => {
              toast.action?.run();
              dismiss();
            }}
          >
            {toast.action.label}
          </Button>
        )}
        <IconButton icon="close" label={l10n.t("Dismiss notification")} tooltip={false} onClick={dismiss} />
      </div>
    </div>
  );
}

/**
 * Renders the platform's toast queue. The App mounts it once, inside the bottom region, so toasts float just
 * above the dock and composer. Show toasts with `useToast()` from platform.
 */
export function ToastHost() {
  const platform = usePlatform();
  const toasts = useStore(platform.toasts.store, (state) => state.toasts);
  return (
    <section className="pia-toasts" aria-label={l10n.t("Notifications")}>
      {toasts.map((toast) => (
        <ToastView key={toast.id} toast={toast} onDismiss={platform.toasts.dismiss} />
      ))}
    </section>
  );
}
