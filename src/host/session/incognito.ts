// What changes for an incognito chat (core.md §9.6), applied once in the ChatSessionImpl constructor so that no path
// through the session can reach the real logger or the shared checkpoint store:
//
//   logger        writes nothing (the user's choice, 2026-12-04: incognito chats leave no log lines)
//   checkpoints   one MemoryCheckpointStore for the chat, dropped with it
//   actions       a refused link is not logged
//
// No `vscode` import.

import { MemoryCheckpointStore, memoryCheckpointService } from "../checkpoint/memoryStore";
import type { HostActions, Logger, SessionDeps } from "../ports";

const nothing = (): void => {};

/** A logger that writes nothing. */
export const SILENT_LOGGER: Logger = Object.freeze({ debug: nothing, info: nothing, warn: nothing, error: nothing });

export interface IncognitoDeps {
  deps: SessionDeps;
  /** The chat's checkpoints; cleared when the chat is disposed. */
  checkpoints: MemoryCheckpointStore;
}

export function incognitoDeps(deps: SessionDeps): IncognitoDeps {
  const checkpoints = new MemoryCheckpointStore({ logger: SILENT_LOGGER });
  // A proxy, not a spread: the actions may be a class instance whose methods live on its prototype.
  const actions: HostActions = new Proxy(deps.actions, {
    get(target, property) {
      if (property === "openLink") return (url: string) => target.openLink(url, { quiet: true });
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    deps: { ...deps, logger: SILENT_LOGGER, actions, checkpoints: memoryCheckpointService(checkpoints) },
    checkpoints,
  };
}
