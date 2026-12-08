// Permissions tab: the default approval mode for new chats, the saved approval rules (workspace and user), the
// always-confirm paths, notifications and checkpoints. VS Code settings and VS Code storage only.

import type { PermissionMode } from "@shared/protocol/common";
import * as l10n from "@vscode/l10n";
import { useId } from "react";
import { Badge, Button, IconButton } from "../../ui";
import { useClient, useRun, useSnap } from "../context";
import { modeDescription, modeLabel, ruleEffectLabel, ruleScopeLabel } from "../labels";
import { Checkbox, Mono, Section } from "../parts";

const MODES: readonly PermissionMode[] = ["ask", "acceptEdits", "auto", "plan"];

export function PermissionsTab() {
  return (
    <div className="pia-settings__tab">
      <DefaultMode />
      <Rules />
      <Protected />
      <Other />
    </div>
  );
}

function DefaultMode() {
  const client = useClient();
  const run = useRun();
  const mode = useSnap((s) => s.permissions.defaultMode);
  const available = useSnap((s) => s.permissions.availableModes);
  const trusted = useSnap((s) => s.workspace.trusted);
  // A radio group per page (the state gallery renders several pages in one document).
  const group = useId();
  return (
    <Section
      title={l10n.t("Default approval mode")}
      description={l10n.t("The mode new chats start in. Each chat can switch with Shift+Tab or the mode picker.")}
    >
      <fieldset className="pia-settings__fieldset">
        <legend className="pia-sr-only">{l10n.t("Default approval mode")}</legend>
        {MODES.map((value) => {
          const allowed = available.includes(value);
          return (
            <label
              key={value}
              className="pia-settings__radio pia-settings__radio--block"
              data-disabled={allowed ? undefined : ""}
            >
              <input
                type="radio"
                name={group}
                value={value}
                checked={mode === value}
                disabled={!allowed}
                onChange={() =>
                  void run("permissions.setDefaultMode", () =>
                    client.request("permissions.setDefaultMode", { mode: value }),
                  )
                }
              />
              <span className="pia-settings__check-text">
                <span>
                  {modeLabel(value)}
                  {value === "auto" && (
                    <Badge tone="warning" icon="warning">
                      {l10n.t("no confirmations")}
                    </Badge>
                  )}
                </span>
                <span className="pia-settings__hint pia-prose">{modeDescription(value)}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {!trusted && (
        <p className="pia-settings__hint pia-prose">{l10n.t("In Restricted Mode only Ask and Plan are available.")}</p>
      )}
    </Section>
  );
}

function Rules() {
  const client = useClient();
  const run = useRun();
  const rules = useSnap((s) => s.permissions.rules);
  const saved = rules.filter((rule) => rule.scope !== "session");
  return (
    <Section
      title={l10n.t("Saved rules")}
      description={l10n.t(
        'Rules are added from approval prompts in the chat ("Always allow…"). Workspace rules apply only in this workspace and only while it is trusted.',
      )}
    >
      {saved.length === 0 ? (
        <p className="pia-settings__hint">{l10n.t("No saved rules.")}</p>
      ) : (
        <div className="pia-settings__table-wrap">
          <table className="pia-settings__table">
            <thead>
              <tr>
                <th scope="col">{l10n.t("Applies to")}</th>
                <th scope="col">{l10n.t("Effect")}</th>
                <th scope="col">{l10n.t("Tool")}</th>
                <th scope="col">{l10n.t("Limited to")}</th>
                <th scope="col">
                  <span className="pia-sr-only">{l10n.t("Actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {saved.map((rule) => (
                <tr key={rule.id}>
                  <td>{ruleScopeLabel(rule.scope)}</td>
                  <td>
                    <Badge
                      tone={rule.effect === "allow" ? "success" : "error"}
                      icon={rule.effect === "allow" ? "check" : "circle-slash"}
                    >
                      {ruleEffectLabel(rule.effect)}
                    </Badge>
                  </td>
                  <th scope="row">
                    <Mono>{rule.tool}</Mono>
                  </th>
                  <td>{rule.pattern ? <Mono>{rule.pattern}</Mono> : <span className="pia-muted">—</span>}</td>
                  <td className="pia-settings__actions">
                    <span className="pia-settings__action-group">
                      <IconButton
                        icon="trash"
                        label={l10n.t("Remove the rule for {0}", rule.tool)}
                        onClick={() =>
                          void run(`rule:${rule.id}`, () => client.request("permissions.removeRule", { id: rule.id }))
                        }
                      />
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function Protected() {
  const paths = useSnap((s) => s.permissions.protectedPaths);
  return (
    <Section
      title={l10n.t("Always-confirm paths")}
      description={l10n.t(
        "Edits to these paths always ask, in every mode: they can run code or hold credentials (Git internals, .env files, VS Code and Pi settings, SSH keys).",
      )}
    >
      <ul className="pia-settings__chips">
        {paths.map((glob) => (
          <li key={glob} className="pia-settings__chip">
            <Mono>{glob}</Mono>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function Other() {
  const client = useClient();
  const run = useRun();
  const notify = useSnap((s) => s.permissions.notifyWhenHidden);
  const checkpoints = useSnap((s) => s.advanced.checkpoints.enabled);
  return (
    <Section title={l10n.t("While the agent works")}>
      <Checkbox
        checked={notify}
        label={l10n.t("Notify me when an approval is waiting and the chat is not visible")}
        onChange={(value) =>
          void run("permissions.update", () => client.request("permissions.update", { notifyWhenHidden: value }))
        }
      />
      <Checkbox
        checked={checkpoints}
        label={l10n.t("Keep checkpoints of edited files")}
        description={l10n.t("Lets you rewind the files the agent changed to an earlier message.")}
        onChange={(value) =>
          void run("advanced.update", () => client.request("advanced.update", { checkpointsEnabled: value }))
        }
      />
      <Button
        size="sm"
        variant="ghost"
        icon="settings-gear"
        onClick={() =>
          void run("settings.openVsCode", () => client.request("settings.openVsCode", { key: "piAtelier.approval" }))
        }
      >
        {l10n.t("More in VS Code settings")}
      </Button>
    </Section>
  );
}
