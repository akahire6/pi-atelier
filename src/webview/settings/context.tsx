// React bindings of the settings client: provider, selectors and a helper that runs a request with a busy flag and
// a localized notice on failure.

import type { SettingsSnapshot } from "@shared/protocol/settings";
import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";
import { useStore } from "zustand";
import { type Formatters, formattersFor } from "../platform";
import { isSettingsRequestError, type SettingsClient, type SettingsState } from "./client";
import { settingsErrorText } from "./labels";

export { useShallow } from "zustand/react/shallow";

const ClientContext = createContext<SettingsClient | null>(null);

export function SettingsProvider({ client, children }: { client: SettingsClient; children: ReactNode }) {
  return <ClientContext value={client}>{children}</ClientContext>;
}

export function useClient(): SettingsClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient must be used inside <SettingsProvider>");
  return client;
}

export function useSettings<T>(selector: (state: SettingsState) => T): T {
  return useStore(useClient().store, selector);
}

/** Selects from the snapshot. Only for components rendered after the first snapshot arrived. */
export function useSnap<T>(selector: (snapshot: SettingsSnapshot) => T): T {
  return useStore(useClient().store, (state) => selector(state.snapshot as SettingsSnapshot));
}

export function useBusy(key: string): boolean {
  return useStore(useClient().store, (state) => key in state.busy);
}

export function useFormat(): Formatters {
  const locale = useSettings((state) => state.locale);
  return useMemo(() => formattersFor(locale), [locale]);
}

export interface RunOptions {
  /** Return true when the error was shown another way (inline). */
  onError?(error: unknown): boolean | undefined;
}

/**
 * `run(key, task)`: marks `key` busy while `task` runs; a failed request becomes a localized error notice. Resolves
 * with the task's value, or undefined when it failed.
 */
export function useRun(): <T>(key: string, task: () => Promise<T>, options?: RunOptions) => Promise<T | undefined> {
  const client = useClient();
  return useCallback(
    async <T,>(key: string, task: () => Promise<T>, options: RunOptions = {}) => {
      client.actions.setBusy(key, true);
      try {
        return await task();
      } catch (error) {
        if (!options.onError?.(error)) {
          if (isSettingsRequestError(error)) {
            if (error.code !== "disposed") client.actions.notify("error", settingsErrorText(error.code, error.detail));
          } else {
            client.actions.notify("error", settingsErrorText("internal", ""));
          }
        }
        return undefined;
      } finally {
        client.actions.setBusy(key, false);
      }
    },
    [client],
  );
}
