// Inline or deferred content of a tool result (or of cut arguments), with a visible loading state.
//
// Deferral is a loading strategy, never truncation (design §7.1): a deferred body is fetched with `body.get` when the
// view that needs it is mounted (the card is open and the tab is selected). Very large bodies wait for a click
// ("Load 2.4 MB") so opening a card never stalls the view; the size is always shown.

import type { BodyRef, DeferredRef, ResultBlock } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { type ReactNode, useState } from "react";
import { useBody, useFormat } from "../platform";
import { Button, Spinner } from "../ui";

/** Deferred bodies up to this size load as soon as they are shown; larger ones wait for a click. */
export const AUTO_LOAD_BYTES = 512 * 1024;

export type BodyState =
  | { status: "none" }
  | { status: "ready"; blocks: ResultBlock[] }
  | { status: "loading"; ref: DeferredRef }
  | { status: "held"; ref: DeferredRef; load(): void }
  | { status: "error"; ref: DeferredRef; retry(): void };

const NONE: BodyState = { status: "none" };

/** Resolves a `BodyRef` to blocks. Pass `enabled: false` to keep a deferred body unloaded. */
export function useBodyBlocks(body: BodyRef | undefined, enabled = true): BodyState {
  const deferred = body && "deferred" in body ? body.deferred : undefined;
  const [requested, setRequested] = useState(false);
  const wanted = deferred !== undefined && enabled && (requested || deferred.bytes <= AUTO_LOAD_BYTES);
  const loaded = useBody(wanted && deferred ? deferred.key : null);
  if (!body) return NONE;
  if ("inline" in body) return { status: "ready", blocks: body.inline };
  if (!deferred) return NONE;
  if (!wanted) return { status: "held", ref: deferred, load: () => setRequested(true) };
  switch (loaded.status) {
    case "ready":
      return { status: "ready", blocks: loaded.value };
    case "error":
      return { status: "error", ref: deferred, retry: loaded.retry };
    default:
      return { status: "loading", ref: deferred };
  }
}

/** Renders the loading / held / error state of a body, or `children(blocks)` once it is ready. */
export function BodyGate({
  state,
  children,
  empty,
}: {
  state: BodyState;
  children: (blocks: ResultBlock[]) => ReactNode;
  /** Shown when there is no body at all. */
  empty?: ReactNode;
}) {
  const format = useFormat();
  switch (state.status) {
    case "none":
      return <>{empty ?? null}</>;
    case "ready":
      return <>{children(state.blocks)}</>;
    case "loading":
      return (
        <div className="pia-tool__loading" role="status">
          <Spinner />
          <span>{l10n.t("Loading {0}…", format.bytes(state.ref.bytes))}</span>
        </div>
      );
    case "held":
      return (
        <div className="pia-tool__loading">
          <Button size="sm" icon="cloud-download" onClick={state.load}>
            {l10n.t("Load {0}", format.bytes(state.ref.bytes))}
          </Button>
        </div>
      );
    case "error":
      return (
        <div className="pia-tool__loading" role="alert">
          <span>{l10n.t("Could not load the content ({0}).", format.bytes(state.ref.bytes))}</span>
          <Button size="sm" icon="refresh" onClick={state.retry}>
            {l10n.t("Retry")}
          </Button>
        </div>
      );
  }
}
