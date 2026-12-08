// The editor box: the textarea with its highlight underlay, the `@` / `/` popups at the caret, image paste and drop,
// and every key the composer handles. All key paths go through the IME guard first: while a composition is active
// (`isComposing`, or keyCode 229), no key sends, moves a popup selection, picks an item or stops the run.

import type { MentionItemVM, SlashCommandVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  chordLabels,
  createCompositionGuard,
  matchesChord,
  useAnnounce,
  useConfig,
  useHostInfo,
  useLocalActions,
  useLocalUi,
  usePlatform,
  useSnapshot,
  useUiAction,
} from "../platform";
import { Badge, Codicon, cx, Spinner } from "../ui";
import type { ComposerActions } from "./actions";
import { Editor, syncMirrorScroll } from "./Editor";
import { filesOf } from "./images";
import { attachmentIcon, commandDescription, commandScopeLabel, commandSourceLabel, mentionLabel } from "./labels";
import { optionId, SuggestPopup } from "./SuggestPopup";
import {
  type DraftEdit,
  deleteReferenceBefore,
  findTrigger,
  firstTokenEnd,
  insertWithSpacing,
  leadingShell,
  mentionText,
  needsArgument,
  rankCommands,
  replaceRange,
} from "./text";
import { useMentionSearch } from "./useMentionSearch";

function MentionRow({ item }: { item: MentionItemVM }) {
  const label = mentionLabel(item);
  return (
    <>
      <Codicon name={attachmentIcon(item.kind)} className="pia-suggest__icon" />
      <span className="pia-suggest__main">
        <span className="pia-suggest__label">{label}</span>
        {item.detail && item.detail !== label && <span className="pia-suggest__detail">{item.detail}</span>}
      </span>
    </>
  );
}

function CommandRow({ command }: { command: SlashCommandVM }) {
  const description = commandDescription(command);
  return (
    <>
      <Codicon name={command.supported ? "symbol-event" : "terminal"} className="pia-suggest__icon" />
      <span className="pia-suggest__main">
        <span className="pia-suggest__label">
          <span className="pia-mono">/{command.name}</span>
          {command.argHint && <span className="pia-suggest__arg pia-mono"> {command.argHint}</span>}
        </span>
        {command.supported ? (
          description && <span className="pia-suggest__detail">{description}</span>
        ) : (
          <span className="pia-suggest__detail">{l10n.t("Run this in Pi's terminal (Enter opens it)")}</span>
        )}
      </span>
      <span className="pia-suggest__badges">
        <Badge tone="outline">{commandSourceLabel(command.source)}</Badge>
        {command.scope && <Badge tone="outline">{commandScopeLabel(command.scope)}</Badge>}
      </span>
    </>
  );
}

export interface EditorBoxProps {
  canSend: boolean;
  actions: ComposerActions;
}

export function EditorBox({ canSend, actions }: EditorBoxProps) {
  const platform = usePlatform();
  const draft = useLocalUi((l) => l.draft);
  const { setDraft } = useLocalActions();
  const commands = useSnapshot((s) => s.commands);
  const running = useSnapshot((s) => s.run.phase !== "idle");
  const sendKey = useConfig((c) => c.sendKey);
  const enterWhileStreaming = useConfig((c) => c.enterWhileStreaming);
  const { platform: os } = useHostInfo();

  const textarea = useRef<HTMLTextAreaElement>(null);
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const guard = useMemo(() => createCompositionGuard(), []);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [activeState, setActiveState] = useState<{ key: string; index: number }>({ key: "", index: 0 });
  const [dragging, setDragging] = useState(false);
  /** References inserted whole (from the popup or the editor): Backspace removes them at once, no popup for them. */
  const atomic = useRef(new Set<string>());
  /** The text the textarea itself last produced; anything else came from outside (setDraft, undo, popups). */
  const lastTyped = useRef(draft.text);
  const listId = useId();

  // --- the draft in the textarea --------------------------------------------------------------

  const applyEdit = useCallback(
    (edit: DraftEdit) => {
      setDraft(edit);
    },
    [setDraft],
  );

  // Put the caret back where the persisted draft had it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on mount
  useLayoutEffect(() => {
    textarea.current?.setSelectionRange(draft.selectionStart, draft.selectionEnd);
  }, []);

  // Place the caret after a change that did not come from typing (setDraft, undo, a popup pick, insertText).
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el || draft.text === lastTyped.current) return;
    lastTyped.current = draft.text;
    el.setSelectionRange(draft.selectionStart, draft.selectionEnd);
    syncMirrorScroll(el);
  }, [draft]);

  useEffect(() => {
    if (draft.text === "") atomic.current.clear();
  }, [draft.text]);

  const focus = useCallback(() => {
    const el = textarea.current;
    if (!el) return;
    el.focus();
  }, []);

  // --- host UI actions --------------------------------------------------------------------------

  useUiAction("focusInput", focus);
  useUiAction("blurInput", () => textarea.current?.blur());
  // The platform already stashed the old draft and offered undo; follow with the caret at the end.
  useUiAction("setDraft", focus);
  useUiAction("insertText", ({ text }) => {
    const current = platform.store.getState().local.draft;
    const edit = insertWithSpacing(current.text, current.selectionStart, current.selectionEnd, text);
    const token = text.trim();
    if (token.startsWith("@")) atomic.current.add(token);
    applyEdit(edit);
    focus();
  });

  // --- popups ---------------------------------------------------------------------------------

  const trigger = useMemo(
    () => findTrigger(draft.text, draft.selectionStart, draft.selectionEnd, atomic.current),
    [draft],
  );
  const triggerKey = trigger ? `${trigger.kind}:${trigger.start}` : null;
  const triggerOpen = trigger !== null && triggerKey !== dismissed;

  // While composing, keep searching for what was there before the preedit; search again after it is committed.
  const frozenQuery = useRef<string | null>(null);
  const liveQuery = triggerOpen && trigger.kind === "mention" ? trigger.query : null;
  if (!composing) frozenQuery.current = liveQuery;
  const mention = useMentionSearch(triggerOpen && trigger.kind === "mention" ? frozenQuery.current : null);

  const slashItems = useMemo(
    () => (triggerOpen && trigger.kind === "slash" ? rankCommands(commands, trigger.query) : []),
    [triggerOpen, trigger, commands],
  );

  const popup: "mention" | "slash" | null = !triggerOpen
    ? null
    : trigger.kind === "slash"
      ? slashItems.length > 0
        ? "slash"
        : null
      : "mention";
  const itemCount = popup === "slash" ? slashItems.length : popup === "mention" ? mention.items.length : 0;
  /** The `@` list still shows the previous query's results while the new search runs: Enter and Tab must wait. */
  const staleMentions = popup === "mention" && (mention.status === "loading" || mention.query !== frozenQuery.current);
  const activeKey = `${triggerKey ?? ""}|${trigger?.query ?? ""}|${itemCount}`;
  const activeIndex = activeState.key === activeKey ? Math.min(activeState.index, Math.max(0, itemCount - 1)) : 0;
  const setActive = (index: number) => setActiveState({ key: activeKey, index });

  const dismiss = useCallback(() => setDismissed(triggerKey), [triggerKey]);

  // Say how many suggestions there are (the list is not a live region, and focus stays in the text field).
  const announce = useAnnounce();
  const listSize =
    popup === "slash"
      ? slashItems.length
      : popup === "mention" && mention.status === "ready"
        ? mention.items.length
        : null;
  const listQuery = popup === "mention" ? mention.query : popup === "slash" ? trigger?.query : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query with as many results is news too
  useEffect(() => {
    if (listSize === null) return;
    announce(
      listSize === 0
        ? l10n.t("No suggestions")
        : listSize === 1
          ? l10n.t("1 suggestion")
          : l10n.t("{0} suggestions", listSize),
    );
  }, [listSize, listQuery, announce]);

  // Close on a press outside the editor and the popup.
  useEffect(() => {
    if (!popup) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (textarea.current?.contains(target)) return;
      if ((target as Element).closest?.(".pia-suggest")) return;
      dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [popup, dismiss]);

  const pickMention = (item: MentionItemVM | undefined) => {
    if (!item || !trigger) return;
    if ((item.kind === "file" || item.kind === "folder" || item.kind === "symbol") && item.path) {
      // A symbol is a file reference with the symbol's line range.
      const source = item.kind === "folder" ? "folder" : "file";
      const token = mentionText(item.path);
      atomic.current.add(token);
      const after = draft.text.slice(trigger.end);
      const edit = replaceRange(draft.text, trigger.start, trigger.end, /^\s/.test(after) ? token : `${token} `);
      applyEdit(
        /^\s/.test(after)
          ? { ...edit, selectionStart: edit.selectionStart + 1, selectionEnd: edit.selectionEnd + 1 }
          : edit,
      );
      // Also offer it as a chip; until the host supports attachments the text reference is what Pi gets.
      void platform.request({ kind: "attach.add", source, path: item.path }, { toast: false }).catch(() => {});
      return;
    }
    if (item.kind === "symbol") return; // a symbol without a path: nothing to insert
    // Selection, problems, terminal: chips only. Keep the typed text until the host has added the chip.
    const typed = draft.text.slice(trigger.start, trigger.end);
    const start = trigger.start;
    dismiss();
    platform
      .request({ kind: "attach.add", source: item.kind }, { toast: false })
      .then(() => {
        const current = platform.store.getState().local.draft;
        if (current.text.slice(start, start + typed.length) === typed) {
          applyEdit(replaceRange(current.text, start, start + typed.length, ""));
        }
      })
      .catch(() => {
        platform.toasts.show({ level: "warning", title: l10n.t("Could not attach {0}.", mentionLabel(item)) });
      });
  };

  const pickCommand = (command: SlashCommandVM | undefined, how: "enter" | "tab" | "click") => {
    if (!command || !trigger) return;
    if (!command.supported) {
      dismiss();
      platform.send({ kind: "open.terminal" });
      return;
    }
    const tokenEnd = firstTokenEnd(draft.text);
    const rest = draft.text.slice(tokenEnd).trim();
    const complete = how !== "enter" || (needsArgument(command) && rest === "");
    if (complete) {
      const after = draft.text.slice(tokenEnd);
      const insert = `/${command.name}${/^\s/.test(after) ? "" : " "}`;
      const edit = replaceRange(draft.text, 0, tokenEnd, insert);
      applyEdit(
        /^\s/.test(after)
          ? { ...edit, selectionStart: edit.selectionStart + 1, selectionEnd: edit.selectionEnd + 1 }
          : edit,
      );
      dismiss();
      return;
    }
    actions.submit("primary", rest ? `/${command.name} ${rest}` : `/${command.name}`);
  };

  const pick = (index: number, how: "enter" | "tab" | "click") => {
    if (popup === "slash") pickCommand(slashItems[index], how);
    else if (popup === "mention") pickMention(mention.items[index]);
  };

  // --- keys -----------------------------------------------------------------------------------

  const primaryChords = sendKey === "enter" ? ["enter", "mod+enter"] : ["mod+enter"];
  const alternateChords = sendKey === "enter" ? ["alt+enter"] : ["alt+enter", "mod+alt+enter"];

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // The IME owns every key while composing (keyCode 229, isComposing, and the Enter right after compositionend).
    if (guard.isComposing(event)) {
      if (event.key === "Enter" && event.keyCode !== 229) event.preventDefault();
      return;
    }
    if (popup) {
      if (matchesChord(event, "arrowdown", os) && itemCount > 0) {
        event.preventDefault();
        setActive((activeIndex + 1) % itemCount);
        return;
      }
      if (matchesChord(event, "arrowup", os) && itemCount > 0) {
        event.preventDefault();
        setActive((activeIndex - 1 + itemCount) % itemCount);
        return;
      }
      if (matchesChord(event, "tab", os) && itemCount > 0) {
        event.preventDefault();
        if (!staleMentions) pick(activeIndex, "tab");
        return;
      }
      if (matchesChord(event, ["enter", ...primaryChords], os) && itemCount > 0) {
        // Never a stale item: while the search for what was just typed runs, Enter does nothing (and sends nothing).
        event.preventDefault();
        if (!staleMentions) pick(activeIndex, "enter");
        return;
      }
      if (matchesChord(event, "escape", os)) {
        // Only the popup closes: the dock and the run never see this Esc.
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        return;
      }
    }
    if (matchesChord(event, primaryChords, os)) {
      event.preventDefault();
      if (actions.submit("primary")) focus();
      return;
    }
    if (matchesChord(event, alternateChords, os)) {
      event.preventDefault();
      if (actions.submit("alternate")) focus();
      return;
    }
    if (matchesChord(event, "escape", os)) {
      if (draft.text.trim() === "" && actions.escape()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (matchesChord(event, "backspace", os)) {
      const el = event.currentTarget;
      if (el.selectionStart !== el.selectionEnd) return;
      const edit = deleteReferenceBefore(el.value, el.selectionStart, atomic.current);
      if (edit) {
        event.preventDefault();
        atomic.current.delete(el.value.slice(edit.selectionStart, el.selectionStart));
        applyEdit(edit);
      }
    }
  };

  // --- paste and drop -------------------------------------------------------------------------

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { images } = filesOf(event.clipboardData);
    if (images.length === 0) return;
    // Office apps and browsers put text next to a picture of it: the text is what people mean then.
    const text = event.clipboardData.getData("text/plain");
    if (text.trim() !== "") return;
    event.preventDefault();
    actions.attachImages(images);
  };

  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    if (!hasFiles(event)) return;
    event.preventDefault();
    const { images, others } = filesOf(event.dataTransfer);
    if (images.length > 0) actions.attachImages(images);
    if (others.length > 0) {
      platform.toasts.show({
        level: "info",
        title: l10n.t("Only images can be dropped here. Type @ to mention a file."),
      });
    }
  };

  // --- render ---------------------------------------------------------------------------------

  const shell = leadingShell(draft.text);
  const altEnter = chordLabels("alt+enter", os).join(os === "mac" ? "" : "+");
  const placeholder = !running
    ? l10n.t("Message Pi (@ to mention a file, / for commands, ! for shell)")
    : enterWhileStreaming === "steer"
      ? l10n.t("Steer Pi now, or {0} to send after this run", altEnter)
      : l10n.t("Send after this run, or {0} to steer now", altEnter);

  const mentionStatus =
    popup !== "mention" ? null : mention.status === "error" ? (
      <span className="pia-suggest__message">
        <Codicon name="info" />
        {l10n.t("File search is not available. Type the path; it is sent as text.")}
      </span>
    ) : mention.items.length === 0 ? (
      mention.status === "ready" ? (
        <span className="pia-suggest__message">{l10n.t("No matching files")}</span>
      ) : (
        <span className="pia-suggest__message">
          <Spinner />
          {l10n.t("Searching…")}
        </span>
      )
    ) : null;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the textarea inside is the control
    <div
      className={cx("pia-composer__box", dragging && "is-dragging")}
      data-mode={shell ? "shell" : "text"}
      onDragOver={onDragOver}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <Editor
        textareaRef={textarea}
        value={draft.text}
        mode={shell ? "shell" : "text"}
        anchorAt={popup && trigger ? trigger.start : null}
        onAnchor={setAnchor}
        placeholder={placeholder}
        aria-label={l10n.t("Message")}
        // An editable combobox: the `@` and `/` suggestions pop up from the text field, which keeps the focus.
        role="combobox"
        aria-multiline
        aria-expanded={popup !== null}
        aria-haspopup="listbox"
        aria-autocomplete="list"
        enterKeyHint={sendKey === "enter" ? "send" : "enter"}
        {...(popup
          ? {
              "aria-controls": listId,
              ...(itemCount > 0 ? { "aria-activedescendant": optionId(listId, activeIndex) } : {}),
            }
          : {})}
        onChange={(event) => {
          const el = event.currentTarget;
          lastTyped.current = el.value;
          setDraft({ text: el.value, selectionStart: el.selectionStart, selectionEnd: el.selectionEnd });
        }}
        onSelect={(event) => {
          const el = event.currentTarget;
          if (el.value !== draft.text) return;
          if (el.selectionStart === draft.selectionStart && el.selectionEnd === draft.selectionEnd) return;
          setDraft({ text: el.value, selectionStart: el.selectionStart, selectionEnd: el.selectionEnd });
        }}
        onCompositionStart={() => {
          guard.onCompositionStart();
          setComposing(true);
        }}
        onCompositionEnd={() => {
          guard.onCompositionEnd();
          setComposing(false);
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={(event) => {
          const next = event.relatedTarget as Element | null;
          if (popup && !next?.closest?.(".pia-suggest")) dismiss();
        }}
      />
      {shell && (
        <div className="pia-composer__hint">
          <Codicon name="terminal" />
          <span>
            {shell.excluded
              ? l10n.t("Shell command. The output is shown here but not added to the context.")
              : l10n.t("Shell command. The output is added to the context.")}
          </span>
        </div>
      )}
      {popup === "slash" && (
        <SuggestPopup
          id={listId}
          label={l10n.t("Commands")}
          anchor={anchor}
          context={textarea.current}
          items={slashItems}
          activeIndex={activeIndex}
          itemKey={(command) => `${command.source}:${command.name}`}
          renderItem={(command) => <CommandRow command={command} />}
          isDimmed={(command) => !command.supported}
          onActiveChange={setActive}
          onPick={(index) => pick(index, "click")}
        />
      )}
      {popup === "mention" && (
        <SuggestPopup
          id={listId}
          label={l10n.t("Files and context")}
          anchor={anchor}
          context={textarea.current}
          items={mention.items}
          activeIndex={activeIndex}
          itemKey={(item, index) => `${item.kind}:${item.path ?? item.label}:${index}`}
          renderItem={(item) => <MentionRow item={item} />}
          onActiveChange={setActive}
          onPick={(index) => pick(index, "click")}
          status={mentionStatus}
        />
      )}
      {!canSend && <span className="pia-sr-only">{l10n.t("Sending is not possible right now.")}</span>}
    </div>
  );
}
