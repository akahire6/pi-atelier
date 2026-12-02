import type { ReactNode } from "react";
import { useStore } from "zustand";
import { usePlatform } from "../platform/react";
import "./base.css";

/** The two visually hidden live regions behind `useAnnounce()`. The App mounts them once. */
export function LiveRegions() {
  const announcer = usePlatform().announcer;
  const polite = useStore(announcer.store, (state) => state.polite);
  const assertive = useStore(announcer.store, (state) => state.assertive);
  return (
    <>
      <div className="pia-sr-only" aria-live="polite" aria-atomic="true">
        {polite}
      </div>
      <div className="pia-sr-only" aria-live="assertive" aria-atomic="true">
        {assertive}
      </div>
    </>
  );
}

/** Content for screen readers only. */
export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <span className="pia-sr-only">{children}</span>;
}
