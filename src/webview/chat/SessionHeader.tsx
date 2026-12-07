// Session header (wireframe §6.1, second line): session name, extension subtitle, tree button, overflow menu.
// The view's own title bar actions ([+] [open in tab] [history]) are native VS Code contributions, not ours.

import type { Density } from "@shared/protocol/messages";
import type { RowVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useConfig, useHostInfo, usePlatform, useSend, useSnapshot } from "../platform";
import { Badge, IconButton, Menu, Tooltip } from "../ui";

/** The first line of the first user message, used as a title when the session has no name yet. */
function firstPrompt(rows: readonly RowVM[]): string | undefined {
  for (const row of rows) {
    if (row.kind === "user") return row.text.split("\n", 1)[0]?.slice(0, 120);
  }
  return undefined;
}

export function SessionHeader() {
  const send = useSend();
  const platform = usePlatform();
  const hasSession = useSnapshot((s) => s.session !== null);
  const name = useSnapshot((s) => s.session?.name);
  const hasFile = useSnapshot((s) => Boolean(s.session?.file));
  const fallbackTitle = useSnapshot((s) => (s.session?.name ? undefined : firstPrompt(s.rows)));
  const subtitle = useSnapshot((s) => s.ext.title);
  const externallyModified = useSnapshot((s) => s.session?.externallyModified === true);
  const density = useConfig((c) => c.density);
  // Incognito (core.md §9.6): no session file, so no tree view and no Pi terminal to continue in.
  const incognito = useHostInfo().incognito;

  const title = name ?? fallbackTitle ?? l10n.t("New session");

  return (
    <header className="pia-header">
      <div className="pia-header__titles">
        <h1 className="pia-header__title pia-truncate" title={title}>
          {title}
        </h1>
        {subtitle && (
          <div className="pia-header__subtitle pia-truncate" title={subtitle}>
            {subtitle}
          </div>
        )}
      </div>
      {incognito && (
        <Tooltip
          content={l10n.t(
            "Nothing from this chat is saved on this device. Closing the tab or reloading the window ends it for good.",
          )}
        >
          <Badge tone="info" icon="eye-closed" tabIndex={0} className="pia-header__incognito">
            {l10n.t("Incognito")}
          </Badge>
        </Tooltip>
      )}
      {externallyModified && (
        <Tooltip content={l10n.t("Another program changed this session file.")}>
          <Badge tone="warning" icon="warning" tabIndex={0}>
            {l10n.t("Changed outside")}
          </Badge>
        </Tooltip>
      )}
      <div className="pia-header__actions">
        {hasSession && !incognito && (
          <IconButton
            icon="list-tree"
            label={l10n.t("Show the session tree")}
            onClick={() => send({ kind: "slash.run", name: "tree" })}
          />
        )}
        <Menu.Root>
          <Menu.Trigger render={<IconButton icon="ellipsis" label={l10n.t("More actions")} />} />
          <Menu.Popup align="end">
            {hasSession && (
              <Menu.Item icon="edit" onClick={() => send({ kind: "slash.run", name: "name" })}>
                {l10n.t("Rename session…")}
              </Menu.Item>
            )}
            {hasFile && (
              <Menu.Item icon="go-to-file" onClick={() => send({ kind: "open.sessionFile" })}>
                {l10n.t("Open session file")}
              </Menu.Item>
            )}
            {!incognito && (
              <Menu.Item icon="terminal" onClick={() => send({ kind: "open.terminal" })}>
                {l10n.t("Continue in Pi's terminal")}
              </Menu.Item>
            )}
            <Menu.Separator />
            <Menu.Group>
              <Menu.GroupLabel>{l10n.t("Density")}</Menu.GroupLabel>
              <Menu.RadioGroup value={density} onValueChange={(value) => platform.setPref("density", value as Density)}>
                <Menu.RadioItem value="focus" description={l10n.t("Prompts and answers; tools fold into one line")}>
                  {l10n.t("Focus")}
                </Menu.RadioItem>
                <Menu.RadioItem value="standard" description={l10n.t("One line per tool; diffs and errors open")}>
                  {l10n.t("Standard")}
                </Menu.RadioItem>
                <Menu.RadioItem value="verbose" description={l10n.t("Everything expanded, including hidden messages")}>
                  {l10n.t("Verbose")}
                </Menu.RadioItem>
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator />
            <Menu.Item icon="gear" onClick={() => send({ kind: "open.settings" })}>
              {l10n.t("Settings")}
            </Menu.Item>
            <Menu.Item icon="output" onClick={() => send({ kind: "open.logs" })}>
              {l10n.t("Show logs")}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Root>
      </div>
    </header>
  );
}
