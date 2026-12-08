// Advanced tab: the Pi executable and its version, extra arguments and environment (machine-scoped settings, edited
// in VS Code's settings editor so a repository cannot change them), local endpoints, the output guard, checkpoint
// storage, logs and Pi's files.

import * as l10n from "@vscode/l10n";
import { type FormEvent, useState } from "react";
import { Badge, Banner, Button, Codicon, TextInput } from "../../ui";
import { useBusy, useClient, useFormat, useRun, useSnap } from "../context";
import { parsePositiveInt } from "../drafts";
import { Checkbox, Fact, Mono, Section } from "../parts";

const NONE: string[] = [];

export function AdvancedTab() {
  return (
    <div className="pia-settings__tab">
      <PiSection />
      <Launch />
      <Guard />
      <Storage />
    </div>
  );
}

function useOpenSetting() {
  const client = useClient();
  const run = useRun();
  return (key: string) => void run("settings.openVsCode", () => client.request("settings.openVsCode", { key }));
}

function PiSection() {
  const pi = useSnap((s) => s.pi);
  const piPath = useSnap((s) => s.advanced.piPath);
  const open = useOpenSetting();
  return (
    <Section
      title={l10n.t("Pi")}
      actions={
        <Button size="sm" icon="settings-gear" onClick={() => open("piAtelier.pi.path")}>
          {l10n.t("Set the path in Settings")}
        </Button>
      }
    >
      {!pi.found && (
        <Banner tone="error" live="none" title={l10n.t("Pi was not found")}>
          {l10n.t("Install Pi, or set the path of the pi executable.")}
        </Banner>
      )}
      {pi.found && !pi.supported && (
        <Banner tone="warning" live="none" title={l10n.t("This version of Pi is not supported")}>
          {l10n.t("Update Pi to 1.0.2 or later.")}
        </Banner>
      )}
      <dl className="pia-settings__facts">
        <Fact label={l10n.t("Executable")}>
          {pi.path ? <Mono>{pi.path}</Mono> : <span className="pia-muted">{l10n.t("not found")}</span>}
        </Fact>
        <Fact label={l10n.t("Version")}>
          {pi.version ? (
            <>
              <Mono>{pi.version}</Mono>{" "}
              {pi.supported ? (
                <Badge tone="success" icon="check">
                  {l10n.t("supported")}
                </Badge>
              ) : (
                <Badge tone="warning">{l10n.t("too old")}</Badge>
              )}
            </>
          ) : (
            <span className="pia-muted">—</span>
          )}
        </Fact>
        <Fact label={l10n.t("Path setting")}>
          {piPath ? <Mono>{piPath}</Mono> : <span className="pia-muted">{l10n.t("empty: found automatically")}</span>}
        </Fact>
        <Fact label={l10n.t("Agent directory")}>
          <Mono>{pi.agentDir}</Mono>
        </Fact>
      </dl>
    </Section>
  );
}

function Launch() {
  const args = useSnap((s) => s.advanced.extraArgs);
  const envNames = useSnap((s) => s.advanced.envNames ?? NONE);
  const endpoints = useSnap((s) => s.advanced.extraEndpoints);
  const open = useOpenSetting();
  return (
    <Section
      title={l10n.t("How Pi is started")}
      description={l10n.t(
        "These settings apply to this machine only, so a repository's settings cannot change them. Edit them in VS Code's settings; running chats use them after a restart.",
      )}
    >
      <dl className="pia-settings__facts">
        <Fact label={l10n.t("Extra arguments")}>
          {args.length > 0 ? <Mono>{args.join(" ")}</Mono> : <span className="pia-muted">{l10n.t("none")}</span>}
          <Button size="sm" variant="ghost" onClick={() => open("piAtelier.pi.extraArgs")}>
            {l10n.t("Edit")}
          </Button>
        </Fact>
        <Fact label={l10n.t("Environment variables")}>
          {envNames.length > 0 ? (
            <Mono>{envNames.join(", ")}</Mono>
          ) : (
            <span className="pia-muted">{l10n.t("none")}</span>
          )}
          <Button size="sm" variant="ghost" onClick={() => open("piAtelier.pi.env")}>
            {l10n.t("Edit")}
          </Button>
        </Fact>
        <Fact label={l10n.t("Extra model endpoints")}>
          {endpoints.length > 0 ? (
            <Mono>{endpoints.join(", ")}</Mono>
          ) : (
            <span className="pia-muted">{l10n.t("none")}</span>
          )}
          <Button size="sm" variant="ghost" onClick={() => open("piAtelier.local.endpoints")}>
            {l10n.t("Edit")}
          </Button>
        </Fact>
      </dl>
      {envNames.length > 0 && (
        <p className="pia-settings__hint pia-prose">
          {l10n.t("Only the names are shown here; the values may be secrets.")}
        </p>
      )}
    </Section>
  );
}

function Guard() {
  const client = useClient();
  const run = useRun();
  const guard = useSnap((s) => s.advanced.guard);
  const busy = useBusy("advanced.update");
  const [cap, setCap] = useState(guard.capTokens === undefined ? "" : String(guard.capTokens));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const value = cap.trim() === "" ? null : parsePositiveInt(cap);
    if (value === undefined) {
      client.actions.notify("error", l10n.t("Enter a whole number greater than 0, or leave it empty."));
      return;
    }
    await run("advanced.update", () => client.request("advanced.update", { guardCapTokens: value }));
  };
  return (
    <Section
      title={l10n.t("Tool output guard")}
      description={l10n.t(
        "Cuts long tool results (read, bash, grep, MCP tools) to fit small context windows. The full output is saved to a file the model can read in parts.",
      )}
    >
      <Checkbox
        checked={guard.enabled}
        label={l10n.t("Limit tool output by the model's context window")}
        onChange={(value) =>
          void run("advanced.update", () => client.request("advanced.update", { guardEnabled: value }))
        }
      />
      <form className="pia-settings__field" onSubmit={(event) => void save(event)}>
        <span>{l10n.t("Limit in tokens")}</span>
        <span className="pia-settings__inline-form">
          <TextInput
            className="pia-settings__number"
            inputMode="numeric"
            aria-label={l10n.t("Limit in tokens")}
            placeholder={l10n.t("automatic")}
            disabled={!guard.enabled}
            value={cap}
            onChange={(event) => setCap(event.currentTarget.value)}
          />
          <Button type="submit" size="sm" busy={busy} disabled={!guard.enabled || busy}>
            {l10n.t("Save")}
          </Button>
        </span>
        <span className="pia-settings__hint pia-prose">
          {l10n.t("Empty: 10% of the context window, between 1,000 and 12,500 tokens.")}
        </span>
      </form>
    </Section>
  );
}

function Storage() {
  const client = useClient();
  const run = useRun();
  const format = useFormat();
  const checkpoints = useSnap((s) => s.advanced.checkpoints);
  const modelsFile = useSnap((s) => s.models.file);
  const mcpFile = useSnap((s) => s.mcp.userFile);
  const busy = useBusy("advanced.clearCheckpoints");
  return (
    <Section title={l10n.t("Files and logs")}>
      {checkpoints.limitBytes > 0 && (
        <div className="pia-settings__row">
          <Codicon name="history" />
          <span>
            {l10n.t(
              "Checkpoints use {0} of {1}; kept for {2} days.",
              format.bytes(checkpoints.bytesUsed),
              format.bytes(checkpoints.limitBytes),
              checkpoints.retentionDays,
            )}
          </span>
          {checkpoints.bytesUsed > 0 && (
            <Button
              size="sm"
              variant="danger"
              busy={busy}
              onClick={() =>
                void run("advanced.clearCheckpoints", async () => {
                  const reply = await client.request("advanced.clearCheckpoints", {});
                  client.actions.notify("success", l10n.t("Freed {0}.", format.bytes(reply.bytesFreed)));
                })
              }
            >
              {l10n.t("Delete checkpoints")}
            </Button>
          )}
        </div>
      )}
      <div className="pia-settings__row pia-settings__row--wrap">
        <Button size="sm" icon="output" onClick={() => void run("logs.show", () => client.request("logs.show", {}))}>
          {l10n.t("Show logs")}
        </Button>
        <Button
          size="sm"
          icon="go-to-file"
          disabled={!modelsFile.exists}
          onClick={() => void run("open:models", () => client.request("file.open", { kind: "models.json" }))}
        >
          {l10n.t("Open models.json")}
        </Button>
        <Button
          size="sm"
          icon="go-to-file"
          onClick={() => void run("open:settings", () => client.request("file.open", { kind: "settings.json" }))}
        >
          {l10n.t("Open Pi's settings.json")}
        </Button>
        <Button
          size="sm"
          icon="go-to-file"
          disabled={!mcpFile.exists}
          onClick={() => void run("open:mcp", () => client.request("file.open", { kind: "mcp.json" }))}
        >
          {l10n.t("Open mcp.json")}
        </Button>
      </div>
    </Section>
  );
}
