# Webview: platform, UI kit, chat shell, harness

Read this before writing webview code. It is the contract between lane 4 (this code) and lanes 5 (transcript +
Markdown), 6 (tool cards), 7 (composer) and 8 (approvals). The design is `docs/design/webview.md`; the rules are
`docs/TEAM.md`.

```
src/webview/
  platform/   host connection, store, hooks, requests, persistence, theme, keys, announcer, test utilities
  ui/         tokens.css + primitives (Button, IconButton, Tooltip, Menu, Popover, Collapsible, Tabs, Badge, …)
  chat/       main.tsx, App (layout), SessionHeader, Footer, Onboarding, ConnectionBanner, ErrorBoundary
  harness/    dev harness (index.html), state gallery (gallery.html), spikes (spikes.html), mock host, themes
  transcript/MessageList.tsx   PLACEHOLDER → lane 5
  composer/Composer.tsx        PLACEHOLDER → lane 7
  approval/ApprovalDock.tsx    PLACEHOLDER → lane 8
```

Import only from `../platform` and `../ui` (their `index.ts`), plus `@shared/...`. Deep imports of platform internals
are not part of the contract.

## 1. Run it

```bash
npm run dev:webview          # opens src/webview/harness/index.html
```

- **Harness** (`harness/index.html`): the real `<App/>` on a mock host that replays the 17 fixture scenarios.
  Scenario picker, Play/Pause/Step/Restart, speed (0.25×–10×), **tok/s slider** (drives the synthetic sources and the
  canned answer after you send), theme (Dark+, Light+, HC Dark, HC Light), locale (`en`, `ja` test bundle,
  `pseudo` which wraps every `l10n.t` string in ⟦…⟧ so hard-coded text stands out), width (280/420/900/fill),
  location, OS (⌘ vs Ctrl), density. Fault buttons (drop a batch → gap → resync; bad delta → issue → resync;
  resend snapshot) and host UI actions (`focusInput`, `setDraft`, `insertText`, toast, `cycleDensity`). The right panel
  logs every intent with its reply. "Reload view" recreates the webview and restores it from `setState`.
- Synthetic sources: "endless stream", "stream over 500 rows", "stream over 2000 rows" — for the §21 budgets.
- The mock host gives canned replies (`body.get` sample text of roughly the deferred size, `image.get` a generated
  PNG, `mention.search` a fixed file list, `model.list` three models) and simulates common effects (approvals resolve
  and patch the tool card, dialogs close, `send` adds a user row and streams a canned answer, mode / model / thinking /
  queue / tray / onboarding dismiss / restart). Everything is in `harness/ScenarioHost.ts` if you need more.
- **Gallery** (`harness/gallery.html`): every scenario's final state side by side (tick "Intermediate states" for
  the moments in between and narrow/editor variants), any theme or all four at once, any locale. Each cell is
  `[data-gallery-entry="<id>"]` for axe / screenshot tests.
- **Spikes** (`harness/spikes.html`): the §22 experiments (results in §10 below).

## 2. Reading state

The store mirrors the host's `ChatSnapshot`. Untouched rows, blocks and tool calls keep their object identity across
deltas, so `React.memo` on rows and blocks is all you need.

```tsx
import { useSnapshot, useConfig, useLocalUi, useChat, useShallow, useRow } from "../platform";

const phase = useSnapshot((s) => s.run.phase);          // re-renders only when the phase changes
const rows = useSnapshot((s) => s.rows);                 // the array changes when any row changes
const density = useConfig((c) => c.density);
const draft = useLocalUi((l) => l.draft.text);
const status = useChat((s) => s.status);                 // "connecting" | "live" | "resyncing"
const { mode, modes } = useSnapshot(useShallow((s) => ({ mode: s.mode, modes: s.modes })));
const row = useRow(approval.rowId ?? "");               // a row by id (prefer passing rows down as props)
```

Rules:

1. **Select the smallest slice.** A selector that builds a new object or array on every call (`{ … }`, `.filter`,
   `.map`) must be wrapped in `useShallow`, or zustand v5 re-renders in a loop.
2. **Rows come down as props.** `MessageList` selects `rows` and renders `<Row row={row}/>` with `React.memo`; a row
   component does not subscribe to the whole snapshot.
3. **Derive, don't store.** Compute "tools in this turn" in the selector or `useMemo`; never copy store data into
   `useState`.
4. **Never write the snapshot.** Only the platform applies host batches. You change things by sending intents.
5. `ChatState` also has `config` (`UiConfig`), `theme`, `reducedMotion`, `host` (`location`, `platform`, `locale`)
   and `snapshotEpoch` (increments on every full snapshot: restore scroll position when it changes).

## 3. Sending intents

```tsx
import { useSend, useRequest, isRequestError } from "../platform";

const send = useSend();
send({ kind: "abort" });                                   // fire and forget; the effect arrives as deltas

const request = useRequest();
const { models } = await request({ kind: "model.list" });  // reply typed from IntentReplies
try {
  await request({ kind: "rewind", rowId, what: "code" });
} catch (error) {
  if (isRequestError(error) && error.code === "busy") { /* … */ }
}
```

- `request` adds a `reqId`, resolves with the reply's data and rejects with `RequestError` (`code`: a
  `ReplyErrorCode`, or `timeout` after 30 s, or `disposed`). By default it **already shows a localized toast** chosen by
  the code; pass `{ toast: false }` when you show the failure inline. Never show `error.detail` (raw log text).
- `platform.setPref("density" | "thinking", value)` (via `usePlatform()`) changes a preference at once and sends
  `pref.set`.
- Do not add the user row optimistically; the host answers within a frame or two. Clearing the draft is the exception.

## 4. Local UI state (persisted)

| What                    | Read                                   | Write                                       | Persisted |
| ----------------------- | -------------------------------------- | ------------------------------------------- | --------- |
| Draft text + selection  | `useLocalUi((l) => l.draft)`           | `useLocalActions().setDraft(text \| draft)` | yes       |
| Card expand / collapse  | `useExpanded(key, defaultOpen)`        | the returned setter                         | yes       |
| Transcript scroll anchor| `useLocalUi((l) => l.scrollAnchor)`    | `setScrollAnchor({ rowId, offset } \| null)` | yes       |
| Selected approval       | `useLocalUi((l) => l.dockSelection)`   | `setDockSelection(id)`                      | no        |

```tsx
const [open, setOpen] = useExpanded(call.id, defaultOpenForDensity);   // manual toggles win over density
```

`setState` is written at most every 250 ms while typing, at once when the session key changes, and on `pagehide` /
when the view is hidden. Expansion state and the anchor are dropped when a snapshot carries another `sessionKey`; the
draft is kept.

**Host contract (do not break):** the object passed to `vscode.setState` is
`{ v: 1, sessionKey: string | null, seq?: number, draft, scrollAnchor, expanded }` with `sessionKey` (and `seq`) at
the **top level**. The host's editor-tab serializer (`src/host/webview/chatHub.ts`) reads `sessionKey` from it after a
window reload, and the webview reports both in `ready` (`{ type: "ready", schema, sessionKey, seq }`). See
`platform/persist.ts`.

## 5. Host UI actions, lazy content, time

```tsx
useUiAction("focusInput", () => textarea.current?.focus());          // composer
useUiAction("scrollToRow", ({ rowId }) => scrollTo(rowId));          // transcript
```

| Action                                         | Who handles it                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| `toast`                                        | platform (localized by `ToastCode`), shown by `<ToastHost/>`             |
| `cycleDensity`                                 | platform (`setPref` + announcement); also emitted                        |
| `setDraft`                                     | platform stashes the old draft, replaces it, offers Undo; also emitted   |
| `insertText`                                   | lane 7 (insert at caret). With no listener the platform appends it       |
| `focusInput`, `blurInput`, `openPicker`        | lane 7 (`openPicker: "mode"` → lane 8's ModePicker)                      |
| `focusApproval`                                | lane 8                                                                   |
| `scrollToRow`, `scrollToBottom`                | lane 5                                                                   |

```tsx
const body = useBody(expanded ? ref.key : null);    // { status: "idle" | "loading" | "ready" | "error", value?, retry() }
const image = useImage(visible ? image.id : null);  // ready → { url: "blob:…", mime }; revoked on LRU eviction
const now = useNow(1000, running);                  // platform clock (fixture time in the harness)
const format = useFormat();                          // tokens(2140) → "2.1K", bytes, duration(1200) → "1.2s", time, percent
```

Say "Load 14 kB", never "truncated": deferral is a loading strategy (`format.bytes(ref.bytes)`).

## 6. Keyboard and IME

```tsx
import { createCompositionGuard, matchesChord, useHostInfo } from "../platform";

const guard = useMemo(() => createCompositionGuard(), []);
<textarea
  onCompositionStart={guard.onCompositionStart}
  onCompositionEnd={guard.onCompositionEnd}
  onKeyDown={(e) => {
    if (guard.isComposing(e)) {
      // keyCode 229: the IME owns the key — do nothing. An Enter right after compositionend (WebKit-style):
      if (e.key === "Enter" && e.keyCode !== 229) e.preventDefault();   // no newline, no send
      return;
    }
    if (matchesChord(e, "enter", platform)) { e.preventDefault(); sendDraft(); }
  }}
/>
```

- `isComposing(event)` is the pure guard (`isComposing` or `keyCode === 229`); `matchesChord` never matches during
  composition. Chords: `"mod+enter"` (⌘ on mac, Ctrl elsewhere), `"alt+enter"`, `"shift+tab"`, `"shift+3"` (digits
  are physical keys), `"escape"`, `"j"`.
- `useGlobalKeydown(handler, enabled)` listens on `window` and drops composing events. Skip events whose target is a
  text field (`isTextEntryTarget(e.target)`) unless that is what you want. Never handle a chord that is also a VS Code
  keybinding (`alt+a`, `alt+t`, `ctrl+o` … see design §17).
- `<Kbd chord="mod+enter"/>` renders the platform's spelling.

## 7. Localization (mandatory shape)

```tsx
import * as l10n from "@vscode/l10n";

<button title={l10n.t("Stop the agent")}>{l10n.t("Stop")}</button>;
l10n.t("{0} tool calls", count);
l10n.t({ message: "Ask", comment: ["Name of an approval mode"] });
```

- First argument is always a **string literal**; positional `{0}`. No wrappers, no `t()` helpers, no re-exports
  (the extractor follows the import). Map host codes with a `switch` that has one literal per case (see
  `chat/phase.ts`, `platform/codes.ts`).
- Numbers, sizes, times: `useFormat()` (`Intl` with the webview locale). Raw data (paths, commands, model output,
  extension text) is never translated.
- Japanese: put prose in `.pia-prose` (`line-break: strict; overflow-wrap: anywhere`).
- Check extraction: `npx @vscode/l10n-dev export --outDir <tmp> src/webview` (lane 4's 104 strings extract cleanly).
  The harness `ja` bundle (`harness/l10n.ts`) only covers lane 4's strings; use `pseudo` to find text you forgot.

## 8. UI kit

Styles are plain CSS next to each component, using only `--pia-*` tokens (`ui/tokens.css`), the VS Code font
variables and codicons. Every token maps to a `--vscode-*` variable. High contrast mostly works by itself:
`--vscode-contrastBorder` exists only in HC themes, so tokens like `--pia-surface-border` pick it up there. Reduced
motion zeroes `--pia-duration` and sets `[data-reduced-motion]` on `.pia-root`.

Token groups: type (`--pia-font`, `--pia-mono`, sizes), surfaces (`--pia-bg`, `--pia-fg`, `--pia-fg-muted`,
`--pia-surface`, `--pia-border`, `--pia-popup-*`, `--pia-hover-bg`, `--pia-highlight-*`), focus (`--pia-focus`),
controls (`--pia-button-*`, `--pia-button2-*`, `--pia-input-*`, `--pia-badge-*`, `--pia-kbd-*`, `--pia-link`), status
(`--pia-error`, `--pia-warning`, `--pia-info`, `--pia-success`, `--pia-*-bg`, `--pia-*-border`, `--pia-attention`),
content (`--pia-code-bg`, `--pia-inline-code-*`, `--pia-quote-*`, `--pia-user-*`, `--pia-mention-*`,
`--pia-out-of-context-opacity`), diffs (`--pia-diff-*`), terminal (`--pia-terminal-*`, `--pia-ansi-*` incl. bright),
geometry (`--pia-space-1..7`, `--pia-radius*`, `--pia-control-height*`, `--pia-gutter`), motion, z-index.

Utilities: `.pia-prose`, `.pia-mono`, `.pia-column` (centered column limited by `config.maxContentWidth` in editor
tabs), `.pia-muted`, `.pia-truncate`, `.pia-sr-only`, `.pia-link` (button that looks like a link; links never navigate,
they send `open.link` / `open.file`). The app root is a size container named `pia-app`: adapt narrow sidebars with
`@container pia-app (max-width: 360px) { … }`.

```tsx
import { Badge, Banner, Button, Codicon, Collapsible, EmptyState, IconButton, Kbd, Menu, Popover, Spinner,
  Tabs, TextInput, Tooltip } from "../ui";

<Button variant="primary" shortcut="1" onClick={allow}>{l10n.t("Allow once")}</Button>
<IconButton icon="copy" label={l10n.t("Copy")} onClick={copy} />            // label = aria-label + tooltip
<Tooltip content={l10n.t("Open in editor")} shortcut="d"><Button>…</Button></Tooltip>
<Badge tone="warning" icon="shield">{l10n.t("External content")}</Badge>   // never color alone
<Spinner label={l10n.t("Loading")} />
<Codicon name="terminal" />                                                  // decorative unless `label`

<Menu.Root>
  <Menu.Trigger render={<IconButton icon="ellipsis" label={l10n.t("More actions")} />} />
  <Menu.Popup align="end">
    <Menu.Item icon="copy" shortcut="mod+c" onClick={copy}>{l10n.t("Copy")}</Menu.Item>
    <Menu.Separator />
    <Menu.RadioGroup value={mode} onValueChange={setMode}>
      <Menu.RadioItem value="ask" description={l10n.t("Confirm edits")}>{l10n.t("Ask")}</Menu.RadioItem>
    </Menu.RadioGroup>
  </Menu.Popup>
</Menu.Root>

<Popover.Root>
  <Popover.Trigger render={<Button size="sm">18.4K / 32K</Button>} />
  <Popover.Popup side="top"><Popover.Title>{l10n.t("Context")}</Popover.Title>…</Popover.Popup>
</Popover.Root>

const [open, setOpen] = useExpanded(call.id, defaultOpen);
<Collapsible.Root open={open} onOpenChange={setOpen}>
  <Collapsible.Trigger>{header}</Collapsible.Trigger>
  <Collapsible.Panel>{body}</Collapsible.Panel>
</Collapsible.Root>

<Tabs.Root defaultValue="rendered">
  <Tabs.List aria-label={l10n.t("View")}><Tabs.Tab value="rendered">…</Tabs.Tab></Tabs.List>
  <Tabs.Panel value="rendered">…</Tabs.Panel>
</Tabs.Root>

<Banner tone="warning" title={…} actions={<Button size="sm">…</Button>} onDismiss={…}>{detail}</Banner>
<EmptyState icon="server-process" title={…} actions={…}>{body}</EmptyState>
```

Menu, Popover, Tooltip, Collapsible and Tabs are `@base-ui/react` underneath (keyboard, focus return, ARIA). Popups
render in a portal on `<body>`, outside `.pia-root`: style them with tokens only. Toasts: `useToast()({ level, title,
detail?, action? })`; warnings and errors are sticky. Announcements: `useAnnounce()(text, "polite" | "assertive")`;
streaming text is never a live region; the shell already announces run start / finish, tool runs, new approvals and
dialogs.

## 9. Layout and the placeholders

```
┌ header: SessionHeader (lane 4) ───────────────┐
│ main: MessageList (lane 5) | onboarding panel │   main is a flex column, min-height 0: own your scroller
├ bottom (max 75 %, scrolls) ───────────────────┤
│  toasts float above · connection/onboarding banners (lane 4)
│  ApprovalDock + Widgets aboveEditor (lane 8)
│  Composer (lane 7), with ModePicker (lane 8) passed in
│  Widgets belowEditor (lane 8)
│  Footer (lane 4): phase · elapsed · tok/s · TTFT · ContextMeter (lane 7) · stall / crash hints · StatusStrip (lane 8)
└───────────────────────────────────────────────┘
```

Each region sits in its own error boundary. Replace a placeholder file in place and **keep its export names and
props**; `chat/App.tsx` and `chat/Footer.tsx` import them directly (when your lane grows an `index.ts`, the integrator
can switch these imports to it).

| File (owner)                        | Export                     | Props                                    | Responsibility                                                                                     |
| ----------------------------------- | -------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `transcript/MessageList.tsx` (5)    | `MessageList`              | none                                     | The transcript region: scroller, paging sentinel, follow / jump to latest, anchor save / restore   |
| `composer/Composer.tsx` (7)         | `Composer`                 | `canSend: boolean`, `modePicker: ReactNode` | Queue strip, tray, editor, controls row (mode / model / thinking pickers, send / stop). `canSend` is false before the first snapshot, while blocking onboarding shows and while switching session: keep typing enabled |
|                                     | `ContextMeter`             | none                                     | Footer slot (design §10 context meter + popover)                                                   |
| `approval/ApprovalDock.tsx` (8)     | `ApprovalDock`             | none                                     | Dock above the composer: retry banner, approvals, plan card, extension dialogs; `null` when empty  |
|                                     | `ModePicker`               | none                                     | Rendered by the composer through `modePicker`                                                      |
|                                     | `Widgets`                  | `placement: "aboveEditor" \| "belowEditor"` | Extension widgets for one placement                                                           |
|                                     | `StatusStrip`              | none                                     | Footer slot: `ext.statuses` chips                                                                  |

Notes for the lanes: the footer already shows the phase line, tok/s (≈ when estimated) and TTFT, so lane 7 does not
need a separate `PerfBadge`; the toast host and the `ToastCode` texts live in lane 4 (lane 8 does not need `Toasts`).
Blocking onboarding (`piMissing`, `piTooOld`, `noModel`, `crashed`) replaces `MessageList` and hides the dock.

## 10. Spike outcomes (design §22)

Measured in headless Chromium (Playwright's bundled Chromium 1248) on the **production build** served the way a
webview loads it: page and assets on different origins, the design's CSP (`default-src 'none'; script-src 'nonce-…'
<cspSource>; style-src <cspSource> 'unsafe-inline'; font-src <cspSource>; img-src <cspSource> data: blob:`).

**(a) Scroll strategy, 2000 rows — holds, with one required correction.** `spikes/ScrollSpike.tsx`: turns as
`<section>` with `content-visibility: auto; contain-intrinsic-size: auto 140px`, sticky user row per turn, native
`overflow-anchor`. 2000 rows mount in 26 ms (43 ms without content-visibility); a 100 tok/s flush every 40 ms costs
p50 1.1 ms / p95 3.3 ms / max 4.5 ms including forced layout (budget p95 ≤ 8 ms), no long tasks; heap 10 MB; sticky
prompt stays pinned (offset 0) inside `content-visibility` turns; `scrollIntoView` to a far row lands exactly
(0 px after 1 and 6 frames); prepending 500 rows keeps the visible row in place (0 px drift) when scrolled into the
middle or 300 px from the top. **But at `scrollTop === 0` Chromium does not anchor**: the view jumped by 38 442 px.
MessageList must (1) trigger `rows.loadBefore` from a sentinel with a generous root margin so loading starts before
the top, and (2) on `rows.prepend` while `scrollTop < 1`, record the first visible row's offset before the commit and
restore it in `useLayoutEffect` (or keep `scrollTop ≥ 1`). No need for `@tanstack/react-virtual`. Caveat: rows were
plain text; Markdown/Shiki rows will cost more, so lane 5 should re-run the flush budget with real rows
("stream over 2000 rows" in the harness).

**(b) Textarea + highlight overlay with IME — holds only as an *underlay*.** `spikes/OverlaySpike.tsx`. Alignment:
80 checks (10 samples incl. long unbroken paths, CJK, Thai, emoji ZWJ, tabs, URLs × 4 widths × 2 techniques), 0
mismatches, with identical box model, `white-space: pre-wrap; overflow-wrap: anywhere; line-break: strict;
scrollbar-gutter: stable` on both layers, a trailing zero-width space in the mirror, scroll sync, and `<mark>` with no
padding (use `box-shadow` for visual padding). IME via CDP `Input.imeSetComposition`: the Enter the IME consumes
arrives as `keyCode 229, isComposing: true` and is ignored; the mirror text equals the value during composition; a
deliberate Enter afterwards sends. **Technique A (transparent textarea text over a colored overlay) fails**: the
browser paints the composition decoration over the transparent preedit, so the text being composed is invisible.
**Use technique B**: the textarea keeps its native text, caret, selection and preedit; the layer *behind* it has
transparent text and only paints token backgrounds. References can be tinted, not recolored. Also call
`preventDefault()` on an Enter swallowed right after `compositionend` (otherwise it inserts a newline).

**(c) Shiki JS regex engine under the CSP — holds.** `spikes/shikiSpike.ts`: `createHighlighterCore` +
`createJavaScriptRegexEngine()` + themes and 9 languages through `import("shiki/langs/<lang>.mjs")`. No CSP violations,
no failed requests, all chunks resolved relative to the bundle on the asset origin (`base: "./"`, `modulePreload:
false`). Create 5 ms, each language 2–6 ms, 400 lines of TypeScript in 26 ms. Lazy cost: core + engine chunk 53 kB gz;
typescript 15.7 kB gz, tsx 16.2, python 8.9, bash 5.9, markdown 5.5, go 5.1, rust 2.6, json 0.8, diff 0.7; each theme
≈2 kB. Render tokens as React spans (no `innerHTML`). The chat bundle itself also runs clean under that CSP (codicon
font loads from the asset origin; Base UI's inline style attributes are covered by `'unsafe-inline'` for styles).

Reproduce: the measurement pages are `spikes.html?spike=scroll&auto=1`, `?spike=overlay&auto=1`, `?spike=shiki` (results
in `window.__spike`). The CSP run builds `spikes/main.tsx` with the repo's `vite.config.mts` merged with a different
`input`/`outDir`, then serves it with the policy above; the IME run uses CDP `Input.imeSetComposition` /
`Input.insertText`. Those runner scripts are not in the repo (they need Playwright and would be a second build
config); lane 7/8's Playwright tests should cover the IME and dock cases on the harness, as design §20 says.

## 11. Gallery entries

Add `src/webview/<your-lane>/gallery.entries.ts`:

```ts
import type { GalleryEntry } from "../harness/gallery";

export const galleryEntries: GalleryEntry[] = [
  { id: "tools/bash-running", scenario: "tools-read-bash", at: 3500, title: "bash running, live tail" },
  { id: "tools/edit-expanded", scenario: "tool-gallery", expanded: { g3: true }, intermediate: true },
  { id: "composer/draft", scenario: "stream-thinking-answer", draft: "fix @src/auth.ts#L10-L24", width: 280 },
];
```

The gallery picks every such file up (`import.meta.glob`). An entry selects a fixture scenario, a time (`at`, ms;
omit for the final state) and view options (`width`, `height`, `location`, `config`, `expanded`, `draft`). States that
no scenario covers belong in `src/shared/protocol/fixtures` — ask the integrator, do not fork fixtures in a lane.

## 12. Component tests

```tsx
// @vitest-environment happy-dom
import { readySnapshot, approval } from "@shared/protocol/fixtures";
import { act } from "react";
import { expect, it } from "vitest";
import { renderWithStore } from "../platform/testing";
import { ApprovalDock } from "./ApprovalDock";

it("allows with 1", async () => {
  const view = renderWithStore(readySnapshot("t", { approvals: [approval("ap1", "t1", "edit", "src/a.ts")] }), <ApprovalDock />);
  act(() => view.container.querySelector("button")?.click());
  expect(view.host.lastIntent("approval.resolve")?.intent).toMatchObject({ id: "ap1", decision: "allow" });
  view.emit({ type: "deltas", sessionKey: "t", from: 0, to: 1, deltas: [{ t: "set", key: "approvals", value: [] }] });
  await view.reply("model.list", { models: [] });   // answer the latest request of a kind
  view.unmount();
});
```

`renderWithStore(snapshot, ui, { config, persisted, init, now })` mounts `ui` in a `PlatformProvider` on a
`MemoryHost` (alias `FakeHost`): `host.posted`, `host.intents()`, `host.lastIntent(kind)`, `host.postedOfType(type)`.
`emit` / `reply` wrap `act`; `settle()` flushes pending promises. For logic without React use
`createTestPlatform(snapshot, options)`. Expected behavior is already covered for the store (batches, gap / issue /
duplicate / stray → resync rules, snapshot replacement), requests (correlation, error codes, 30 s timeout), persistence,
the IME guard and chords, the LRU, and an App smoke test over every scenario (`chat/App.test.tsx`).

## 13. Deviations from the design, and open points

- Tokens are named `--pia-*` (the lane brief), not `--pi-*` (design §15).
- The store hooks are `useChat` / `useSnapshot` / `useConfig` / `useLocalUi` (design §18 names the last three).
- The footer owns phase + perf; the toast host and `ToastCode` texts are lane 4's (see §9).
- `request` rejects with `RequestError` whose `code` adds `timeout` and `disposed` to `ReplyErrorCode`.
- Harness theme dumps (`harness/themes/`) are representative values of the four default themes, not captures from a
  running VS Code; replace them with real dumps when someone captures them (design §19).
- Harness chrome (toolbar, gallery controls) is a developer tool and is not localized.
