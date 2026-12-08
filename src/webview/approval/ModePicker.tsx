// The approval mode pill (design §8.1), rendered by the composer at the start of its controls row.
//
// - The menu lists every mode with a one-line explanation; modes the host does not offer right now (an untrusted
//   workspace allows only Ask and Plan) are greyed with the reason.
// - Auto is shown in the warning color. Choosing it the first time asks for confirmation inside the menu; after
//   that (or when the chat is already in Auto) it is chosen directly. The confirmation is remembered for the life
//   of this webview.
// - Shift+Tab in the composer's text field cycles the modes. Auto joins the cycle only once it has been confirmed. On
//   the pill and everywhere else Shift+Tab moves focus back, as it should. A switch to a less restrictive mode is
//   announced assertively: it changes what runs without asking.
// - The host's `openPicker: "mode"` UI action opens the menu.

import { PERMISSION_MODES, type PermissionMode } from "@shared/protocol/common";
import * as l10n from "@vscode/l10n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  isTextEntryTarget,
  matchesChord,
  type Platform,
  useAnnounce,
  useGlobalKeydown,
  useHostInfo,
  usePlatform,
  useRequest,
  useShallow,
  useSnapshot,
  useUiAction,
} from "../platform";
import { Button, Codicon, Kbd, Menu } from "../ui";
import { modeDescription, modeIcon, modeLabel } from "./labels";
import { isLooser, needsAutoConfirmation, nextMode } from "./modes";
import "./approval.css";

/** Platforms (one per webview page) on which the user already confirmed Auto. */
const autoConfirmed = new WeakSet<Platform>();

/**
 * The composer region around the pill: lane 7's `.pia-composer` (or an ancestor marked `data-pia-composer`), else the
 * nearest ancestor that holds a textarea (the editor), without leaving the composer's own region.
 */
function composerRoot(pill: HTMLElement): HTMLElement | null {
  const marked = pill.closest<HTMLElement>(".pia-composer, [data-pia-composer]");
  if (marked) return marked;
  for (let el = pill.parentElement; el; el = el.parentElement) {
    if (el.classList.contains("pia-app") || el.classList.contains("pia-app__stack")) return null;
    if (el.querySelector("textarea")) return el;
  }
  return null;
}

/** Shift+Tab cycles modes when the composer's text field has focus (never on the pill: there it moves focus back). */
function isComposerFocus(target: EventTarget | null, pill: HTMLElement | null): boolean {
  if (!pill || !(target instanceof HTMLElement)) return false;
  if (target.closest(".pia-dock")) return false;
  return composerRoot(pill)?.contains(target) === true && isTextEntryTarget(target);
}

export function ModePicker(): ReactNode {
  const platform = usePlatform();
  const request = useRequest();
  const announce = useAnnounce();
  const host = useHostInfo();
  const { mode, modes, trusted } = useSnapshot(
    useShallow((s) => ({ mode: s.mode, modes: s.modes, trusted: s.trust.workspace })),
  );
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  /** Modes asked for that the host has not reflected yet, oldest first (so quick Shift+Tabs keep moving forward). */
  const pending = useRef<PermissionMode[]>([]);
  const base = (): PermissionMode => pending.current.at(-1) ?? mode;

  useEffect(() => {
    // Already in Auto (restored session, the command palette): the user has made that choice.
    if (mode === "auto") autoConfirmed.add(platform);
    // The host reflected one of our requests: drop it and the older ones. Any other mode means someone else
    // changed it: our requests are stale.
    const at = pending.current.indexOf(mode);
    pending.current = at === -1 ? [] : pending.current.slice(at + 1);
  }, [mode, platform]);

  const apply = (next: PermissionMode) => {
    pending.current = [...pending.current, next];
    request({ kind: "mode.set", mode: next }).catch(() => {
      pending.current = [];
    });
  };

  const choose = (next: PermissionMode) => {
    if (!modes.includes(next)) return;
    if (needsAutoConfirmation(next, autoConfirmed.has(platform))) {
      setConfirming(true);
      return;
    }
    setOpen(false);
    if (next !== base()) apply(next);
  };

  useGlobalKeydown((event) => {
    if (event.defaultPrevented || !matchesChord(event, "shift+tab", host.platform)) return;
    if (!isComposerFocus(event.target, pill.current)) return;
    const from = base();
    const next = nextMode(from, modes, autoConfirmed.has(platform));
    if (!next) return;
    event.preventDefault();
    apply(next);
    announce(l10n.t("Approval mode: {0}", modeLabel(next)), isLooser(next, from) ? "assertive" : "polite");
  });

  useUiAction("openPicker", (action) => {
    if (action.picker !== "mode") return;
    setConfirming(false);
    setOpen(true);
  });

  const unavailable = trusted ? l10n.t("Not available right now") : l10n.t("Not available in an untrusted workspace");

  return (
    <Menu.Root
      open={open}
      modal={false}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setConfirming(false);
      }}
    >
      <Menu.Trigger
        render={
          <Button
            ref={pill}
            size="sm"
            variant="ghost"
            icon={modeIcon(mode)}
            className="pia-mode-pill"
            data-mode={mode}
            aria-label={l10n.t("Approval mode: {0}", modeLabel(mode))}
          >
            {modeLabel(mode)}
            <Codicon name="chevron-down" className="pia-mode-pill__chevron" />
          </Button>
        }
      />
      <Menu.Popup side="top" align="start" className="pia-mode-menu">
        {confirming ? (
          <Menu.Group>
            <Menu.GroupLabel>{l10n.t("Switch to Auto (Pi native)?")}</Menu.GroupLabel>
            <Menu.Item
              icon="warning"
              className="pia-mode-menu__item"
              data-mode="auto"
              description={l10n.t("Nothing will ask before Pi edits files, runs shell commands or calls other tools.")}
              onClick={() => {
                autoConfirmed.add(platform);
                setConfirming(false);
                setOpen(false);
                if (base() !== "auto") apply("auto");
              }}
            >
              {l10n.t("Switch to Auto")}
            </Menu.Item>
            <Menu.Item icon="arrow-left" closeOnClick={false} onClick={() => setConfirming(false)}>
              {l10n.t("Back")}
            </Menu.Item>
          </Menu.Group>
        ) : (
          <>
            <Menu.Group>
              <Menu.GroupLabel>{l10n.t("Approval mode")}</Menu.GroupLabel>
              <Menu.RadioGroup value={mode} onValueChange={(value: PermissionMode) => choose(value)}>
                {PERMISSION_MODES.map((candidate) => {
                  const available = modes.includes(candidate);
                  return (
                    <Menu.RadioItem
                      key={candidate}
                      value={candidate}
                      disabled={!available}
                      label={modeLabel(candidate)}
                      className="pia-mode-menu__item"
                      data-mode={candidate}
                      description={available ? modeDescription(candidate) : unavailable}
                    >
                      <Codicon name={modeIcon(candidate)} className="pia-mode-menu__icon" />
                      {modeLabel(candidate)}
                    </Menu.RadioItem>
                  );
                })}
              </Menu.RadioGroup>
            </Menu.Group>
            <div className="pia-mode-menu__hint" aria-hidden="true">
              <Kbd chord="shift+tab" /> {l10n.t("cycles modes while typing")}
            </div>
          </>
        )}
      </Menu.Popup>
    </Menu.Root>
  );
}
