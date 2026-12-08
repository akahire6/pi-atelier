// MCP tab: Pi's built-in MCP servers (state, transport, tools, exposure and per-tool overrides, context cost),
// enable / disable, sign in, status refresh, the Brave Search preset with key entry, and importing from other apps.
// Read-only when another extension replaced Pi's MCP; project servers are marked when Pi ignores them.

import { MCP_EXPOSURES, type McpExposure, type McpScope } from "@shared/mcp";
import type { McpImportCandidate, McpServerVM } from "@shared/protocol/settings";
import * as l10n from "@vscode/l10n";
import { useState } from "react";
import { Badge, Banner, Button, Codicon, Collapsible, EmptyState, IconButton } from "../../ui";
import { serverKey } from "../client";
import { useBusy, useClient, useFormat, useRun, useSettings, useShallow, useSnap } from "../context";
import { DEFAULT_EXPOSURE, mcpDraftRequest, proposalsForServer, totalDirectTokens } from "../drafts";
import { useProposeAndReview } from "../flow";
import {
  connectionStateText,
  exposureDescription,
  exposureLabel,
  importSkipText,
  importWarningText,
  mcpValidationText,
} from "../labels";
import { Checkbox, Mono, SecretField, Section, Select, type SelectOption } from "../parts";

const BRAVE_PRESET = "brave-search";

function exposureOptions(): SelectOption<McpExposure>[] {
  return MCP_EXPOSURES.map((value) => ({ value, label: exposureLabel(value) }));
}

export function McpTab() {
  const replacedBy = useSnap((s) => s.mcp.replacedBy);
  return (
    <div className="pia-settings__tab">
      {replacedBy && (
        <Banner
          tone="info"
          icon="lock"
          live="none"
          title={l10n.t("Read-only: {0} replaces Pi's built-in MCP support", replacedBy)}
        >
          {l10n.t(
            "Pi sessions do not read mcp.json while it is installed, so editing is turned off here. Remove it to manage servers with Pi Atelier.",
          )}
        </Banner>
      )}
      <Servers />
      <Presets />
      <Imports />
    </div>
  );
}

// ---- Servers ------------------------------------------------------------------------------------------

function Servers() {
  const client = useClient();
  const run = useRun();
  const format = useFormat();
  const servers = useSnap((s) => s.mcp.servers);
  const status = useSnap((s) => s.mcp.status);
  const userFile = useSnap((s) => s.mcp.userFile);
  const projectFile = useSnap((s) => s.mcp.projectFile);
  const hasFolder = useSnap((s) => Boolean(s.workspace.folder));
  const validation = useSnap((s) => s.mcp.validationErrors);
  const contextWindow = useSnap((s) => s.mcp.contextWindow);
  const projectTrusted = useSnap((s) => s.workspace.projectTrusted);
  const refreshing = status.state === "refreshing";
  const direct = totalDirectTokens(servers);
  const hasProject = servers.some((server) => server.scope === "project");

  return (
    <Section
      title={l10n.t("MCP servers")}
      description={
        <>
          {l10n.t("Pi connects to these servers itself. User servers are in:")} <Mono>{userFile.path}</Mono>
          {hasFolder && (
            <>
              {" "}
              {l10n.t("This project's servers are in:")} <Mono>{projectFile.path}</Mono>
            </>
          )}
        </>
      }
      actions={
        <>
          <Button
            size="sm"
            icon="refresh"
            busy={refreshing}
            disabled={refreshing}
            onClick={() => void run("mcp.refresh", () => client.request("mcp.refresh", {}))}
          >
            {l10n.t("Check status")}
          </Button>
          <Button
            size="sm"
            icon="go-to-file"
            disabled={!userFile.exists}
            onClick={() => void run("open:mcp", () => client.request("file.open", { kind: "mcp.json" }))}
          >
            {l10n.t("Open mcp.json")}
          </Button>
        </>
      }
    >
      <p className="pia-settings__hint pia-prose">
        {refreshing
          ? l10n.t("Connecting to every enabled server…")
          : status.state === "never"
            ? l10n.t("Status not checked yet. Checking connects to every enabled server once.")
            : status.state === "failed"
              ? l10n.t("The last status check failed. See the log for details.")
              : status.checkedAt !== undefined
                ? l10n.t("Status checked at {0}.", format.time(status.checkedAt))
                : null}
      </p>
      {userFile.parseError && (
        <Banner tone="error" live="none" title={l10n.t("mcp.json is not valid JSON, so it is not edited here.")}>
          <Mono>{userFile.parseError}</Mono>
        </Banner>
      )}
      {hasProject && projectTrusted !== true && (
        <Banner tone="info" live="none" title={l10n.t("Pi ignores this project's .pi/mcp.json")}>
          {l10n.t("Project servers load only after you trust the project in a Pi chat.")}
        </Banner>
      )}
      {status.note && <p className="pia-settings__hint">{status.note}</p>}
      {status.errors.map((error) => (
        <p key={error} className="pia-settings__warning">
          <Codicon name="warning" /> <Mono>{error}</Mono>
        </p>
      ))}
      {validation.map((error) => (
        <p key={`${error.name}:${error.code}`} className="pia-settings__warning pia-prose">
          <Codicon name="warning" /> {mcpValidationText(error.code, error.name, error.detail)}
        </p>
      ))}
      {direct > 0 && (
        <p className="pia-settings__cost">
          <Codicon name="symbol-numeric" />{" "}
          {contextWindow
            ? l10n.t(
                "Directly declared MCP tools add about {0} tokens to every request ({1} of the model's context window).",
                format.tokens(direct),
                format.percent((direct / contextWindow) * 100),
              )
            : l10n.t("Directly declared MCP tools add about {0} tokens to every request.", format.tokens(direct))}
        </p>
      )}
      {servers.length === 0 ? (
        <EmptyState icon="plug" title={l10n.t("No MCP servers yet")}>
          {l10n.t("Add Brave Search below, or import the servers you use in other apps.")}
        </EmptyState>
      ) : (
        <ul className="pia-settings__list">
          {servers.map((server) => (
            <ServerCard key={serverKey(server.scope, server.name)} server={server} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function stateTone(server: McpServerVM): "success" | "warning" | "error" | "outline" {
  if (server.enabled === false) return "outline";
  switch (server.state) {
    case "connected":
      return "success";
    case "needs-auth":
      return "warning";
    case "failed":
    case "disconnected":
    case "closed":
      return "error";
    default:
      return "outline";
  }
}

function ServerCard({ server }: { server: McpServerVM }) {
  const client = useClient();
  const run = useRun();
  const format = useFormat();
  const proposeAndReview = useProposeAndReview();
  const key = serverKey(server.scope, server.name);
  const draft = useSettings((s) => s.drafts.mcp[key]);
  const readOnly = useSnap((s) => Boolean(s.mcp.replacedBy) || Boolean(s.mcp.userFile.parseError));
  const projectTrusted = useSnap((s) => s.workspace.projectTrusted);
  const trusted = useSnap((s) => s.workspace.trusted);
  const pending = useSnap(useShallow((s) => proposalsForServer(s.proposals, server.name).map((p) => p.id)));
  const [toolsOpen, setToolsOpen] = useState(false);
  const enabled = draft?.enabled ?? server.enabled !== false;
  const exposure = draft?.exposure ?? server.exposure ?? DEFAULT_EXPOSURE;
  const dirty = mcpDraftRequest(server, draft) !== undefined;
  const ignored = server.scope === "project" && projectTrusted !== true;
  const editable = !readOnly && (server.scope === "global" || trusted);
  const tools = server.tools ?? [];
  const directCount = tools.filter((tool) => tool.exposure === "direct").length;
  const transport = server.url ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ");

  return (
    <li className="pia-settings__item" data-dirty={dirty ? "" : undefined}>
      <div className="pia-settings__item-head">
        <strong>{server.name}</strong>
        <Badge tone={stateTone(server)}>{connectionStateText(server.state, enabled)}</Badge>
        <Badge tone="outline">{server.scope === "project" ? l10n.t("project") : l10n.t("user")}</Badge>
        {ignored && <Badge tone="warning">{l10n.t("ignored: project not trusted")}</Badge>}
        {dirty && <Badge tone="warning">{l10n.t("Edited")}</Badge>}
        {pending.length > 0 && <Badge tone="info">{l10n.t("Change waiting")}</Badge>}
        <span className="pia-settings__spacer" />
        {(server.state === "needs-auth" || (server.usesOAuth && server.state !== "connected")) && (
          <Button
            size="sm"
            icon="sign-in"
            onClick={() =>
              void run(`login:${server.name}`, async () => {
                const reply = await client.request("mcp.login", { name: server.name });
                client.actions.notify(
                  "info",
                  reply.started
                    ? l10n.t("Sign-in to {0} started. Finish it in the browser.", server.name)
                    : l10n.t("Sign-in to {0} did not start. See the log for details.", server.name),
                );
              })
            }
          >
            {l10n.t("Sign in")}
          </Button>
        )}
        {server.usesOAuth && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void run(`logout:${server.name}`, () => client.request("mcp.logout", { name: server.name }))}
          >
            {l10n.t("Sign out")}
          </Button>
        )}
        {dirty && (
          <IconButton
            icon="discard"
            label={l10n.t("Undo the edits of {0}", server.name)}
            onClick={() => client.actions.clearMcpDraft(key)}
          />
        )}
        <IconButton
          icon="trash"
          label={l10n.t("Remove {0}", server.name)}
          disabled={!editable}
          onClick={() =>
            void proposeAndReview(`remove:${key}`, () =>
              client.request("mcp.proposeRemove", { name: server.name, scope: server.scope }),
            )
          }
        />
      </div>
      <p className="pia-settings__hint">
        <Mono title={server.source}>
          {server.transport === "http" ? "HTTP" : "stdio"} · {transport}
        </Mono>
      </p>
      {server.overriddenBy && (
        <p className="pia-settings__hint">{l10n.t("Adjusted by the project file {0}", server.overriddenBy)}</p>
      )}
      {server.error && (
        <p className="pia-settings__warning">
          <Codicon name="error" /> <Mono>{server.error.split("\n").slice(0, 3).join("\n")}</Mono>
        </p>
      )}
      {server.missingEnv.length > 0 && <MissingEnv names={server.missingEnv} />}
      {server.packageRunner && (
        <div className="pia-settings__field">
          <p className="pia-settings__warning pia-prose">
            <Codicon name="warning" />{" "}
            {server.packageRunner === "fixable"
              ? l10n.t(
                  "{0} starts a package by name in the folder of each chat's project, so a project's own copy of the package or its registry settings could run instead.",
                  server.name,
                )
              : l10n.t(
                  "{0} starts a package by name in the folder of each chat's project, so a project's own copy of the package or its registry settings could run instead. Its arguments or folder refer to that project folder: give it an absolute folder (cwd), or move it to a project's .pi/mcp.json.",
                  server.name,
                )}
          </p>
          {server.packageRunner === "fixable" && (
            <Button
              size="sm"
              icon="home"
              disabled={!editable}
              onClick={() =>
                void proposeAndReview(`home-cwd:${key}`, () =>
                  client.request("mcp.proposeHomeCwd", { name: server.name }),
                )
              }
            >
              {l10n.t("Run it from the home folder")}
            </Button>
          )}
        </div>
      )}
      <div className="pia-settings__row">
        <Checkbox
          checked={enabled}
          disabled={!editable}
          label={l10n.t("Enabled")}
          onChange={(value) => client.actions.setMcpDraft(key, { enabled: value })}
        />
        <div className="pia-settings__inline-label">
          <span aria-hidden="true">{l10n.t("Exposure")}</span>
          <Select
            label={l10n.t("Exposure of {0}", server.name)}
            value={exposure}
            options={exposureOptions()}
            disabled={!editable}
            onChange={(value) => client.actions.setMcpDraft(key, { exposure: value })}
          />
        </div>
      </div>
      <p className="pia-settings__hint pia-prose">{exposureDescription(exposure)}</p>
      {tools.length > 0 && (
        <p className="pia-settings__cost">
          {server.directToolTokens !== undefined && directCount > 0
            ? l10n.t(
                "Tools: {0} · declared directly: {1} · about {2} tokens per request",
                tools.length,
                directCount,
                format.tokens(server.directToolTokens),
              )
            : l10n.t("Tools: {0} · none declared directly", tools.length)}
        </p>
      )}
      {tools.length > 0 && (
        <Collapsible.Root open={toolsOpen} onOpenChange={setToolsOpen}>
          <Collapsible.Trigger>{l10n.t("Tools ({0})", tools.length)}</Collapsible.Trigger>
          <Collapsible.Panel>
            <table className="pia-settings__table pia-settings__tools">
              <thead>
                <tr>
                  <th scope="col">{l10n.t("Tool")}</th>
                  <th scope="col">{l10n.t("Exposure")}</th>
                </tr>
              </thead>
              <tbody>
                {tools.map((tool) => {
                  const override = draft?.toolExposure?.[tool.name];
                  const own = override === null ? undefined : (override ?? server.toolExposure?.[tool.name]);
                  const value = own ?? "inherit";
                  return (
                    <tr key={tool.name}>
                      <th scope="row">
                        <Mono>{tool.name}</Mono>
                      </th>
                      <td>
                        <Select<McpExposure | "inherit">
                          label={l10n.t("Exposure of the tool {0}", tool.name)}
                          value={value}
                          disabled={!editable}
                          options={[
                            { value: "inherit", label: l10n.t("Like the server ({0})", exposureLabel(exposure)) },
                            ...exposureOptions(),
                          ]}
                          onChange={(next) =>
                            client.actions.setMcpDraft(key, {
                              toolExposure: { [tool.name]: next === "inherit" ? null : next },
                            })
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Collapsible.Panel>
        </Collapsible.Root>
      )}
    </li>
  );
}

/** Variables an entry refers to that Pi would not get: store them in SecretStorage. */
function MissingEnv({ names }: { names: string[] }) {
  const client = useClient();
  const run = useRun();
  return (
    <div className="pia-settings__missing">
      {names.map((name) => (
        <div key={name} className="pia-settings__field">
          <span className="pia-settings__warning">
            <Codicon name="warning" /> {l10n.t("{0} is not set for Pi.", name)}
          </span>
          <SecretField
            label={l10n.t("Value of {0}", name)}
            placeholder={name}
            onSave={async (value) =>
              Boolean(await run(`secret:${name}`, () => client.request("mcp.setSecret", { variable: name, value })))
            }
          />
        </div>
      ))}
      <p className="pia-settings__hint pia-prose">
        {l10n.t(
          "Stored in VS Code's secret storage and passed to Pi in its environment, because Pi reads variable references from there when it connects. Every command the agent runs can read it. For a sensitive key, use a command reference that reads your OS keychain instead. For a terminal, export it yourself.",
        )}
      </p>
    </div>
  );
}

// ---- Presets ------------------------------------------------------------------------------------------

function Presets() {
  const client = useClient();
  const proposeAndReview = useProposeAndReview();
  const preset = useSnap((s) => s.mcp.presets.find((p) => p.id === BRAVE_PRESET));
  const readOnly = useSnap((s) => Boolean(s.mcp.replacedBy));
  const webOn = useSnap((s) => s.web.enabled);
  const busy = useBusy(`preset:${BRAVE_PRESET}`);
  if (!preset) return null;
  return (
    <Section
      title={l10n.t("Brave Search (MCP)")}
      description={l10n.t(
        "The official Brave Search server with two tools, declared directly. Other MCP clients can use the same entry.",
      )}
    >
      {preset.installed ? (
        <p className="pia-settings__hint">
          <Codicon name="pass" /> {l10n.t("Installed as {0}.", preset.name)}
        </p>
      ) : (
        <>
          {webOn && (
            <p className="pia-settings__hint pia-prose">
              {l10n.t(
                "Pi Atelier's own web_search tool is also on. With both, the model sees two search tools; turn one off in the Web search tab.",
              )}
            </p>
          )}
          <SecretField
            label={l10n.t("Brave Search API key")}
            placeholder="BRAVE_API_KEY"
            saveLabel={l10n.t("Add Brave Search")}
            busy={busy}
            disabled={readOnly}
            onSave={async (key) => {
              const reply = await proposeAndReview(`preset:${BRAVE_PRESET}`, () =>
                client.request("mcp.proposePreset", { presetId: BRAVE_PRESET, keys: { BRAVE_API_KEY: key } }),
              );
              return reply !== undefined;
            }}
          />
          <p className="pia-settings__hint pia-prose">
            {l10n.t(
              "The key goes to VS Code's secret storage when you save the change; mcp.json only refers to the BRAVE_API_KEY variable. Pi gets it in its environment, where every command the agent runs can read it.",
            )}
          </p>
        </>
      )}
      {preset.installed && preset.missingEnv.length > 0 && <MissingEnv names={preset.missingEnv} />}
    </Section>
  );
}

// ---- Import -------------------------------------------------------------------------------------------

function Imports() {
  const client = useClient();
  const run = useRun();
  const candidates = useSnap((s) => s.mcp.importCandidates);
  const readOnly = useSnap((s) => Boolean(s.mcp.replacedBy));
  const busy = useBusy("mcp.scanImports");
  const [scanned, setScanned] = useState(false);
  return (
    <Section
      title={l10n.t("Import from other apps")}
      description={l10n.t(
        "Claude Code, Claude Desktop, Cursor, VS Code, Copilot and Cline. Their files are read only when you ask.",
      )}
      actions={
        <Button
          size="sm"
          icon="search"
          busy={busy}
          disabled={busy || readOnly}
          onClick={() =>
            void run("mcp.scanImports", async () => {
              await client.request("mcp.scanImports", {});
              setScanned(true);
            })
          }
        >
          {l10n.t("Look for servers")}
        </Button>
      }
    >
      {candidates.length === 0 ? (
        scanned && <p className="pia-settings__hint">{l10n.t("No MCP servers were found in other apps.")}</p>
      ) : (
        <ul className="pia-settings__list">
          {candidates.map((candidate) => (
            <ImportCandidate key={candidate.id} candidate={candidate} disabled={readOnly} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function sourceLabel(source: McpImportCandidate["source"]): string {
  switch (source) {
    case "claude-code":
      return "Claude Code";
    case "claude-desktop":
      return "Claude Desktop";
    case "cursor":
      return "Cursor";
    case "vscode":
      return "VS Code";
    case "cline":
      return "Cline";
    case "copilot":
      return "GitHub Copilot";
  }
}

function ImportCandidate({ candidate, disabled }: { candidate: McpImportCandidate; disabled: boolean }) {
  const client = useClient();
  const proposeAndReview = useProposeAndReview();
  const trusted = useSnap((s) => s.workspace.trusted);
  const hasFolder = useSnap((s) => Boolean(s.workspace.folder));
  const importable = candidate.servers.filter((server) => !server.skipped);
  const [picked, setPicked] = useState<string[]>(() => importable.map((server) => server.name));
  const [scope, setScope] = useState<McpScope>("global");
  const busy = useBusy(`import:${candidate.id}`);

  const submit = async () => {
    const reply = await proposeAndReview(`import:${candidate.id}`, () =>
      client.request("mcp.proposeImport", { candidateId: candidate.id, names: picked, scope }),
    );
    for (const error of reply?.errors ?? []) {
      client.actions.notify("warning", mcpValidationText(error.code, error.name, error.detail));
    }
  };

  return (
    <li className="pia-settings__item">
      <div className="pia-settings__item-head">
        <strong>{sourceLabel(candidate.source)}</strong>
        <Mono>{candidate.path}</Mono>
      </div>
      <ul className="pia-settings__picks">
        {candidate.servers.map((server) => (
          <li key={server.originalName} className="pia-settings__pick">
            <label className="pia-settings__check" data-disabled={server.skipped ? "" : undefined}>
              <input
                type="checkbox"
                disabled={Boolean(server.skipped) || disabled}
                checked={picked.includes(server.name)}
                onChange={(event) => {
                  const on = event.currentTarget.checked;
                  setPicked((current) => (on ? [...current, server.name] : current.filter((n) => n !== server.name)));
                }}
              />
              <Mono>{server.name}</Mono>
              {server.originalName !== server.name && <span className="pia-muted">({server.originalName})</span>}
            </label>
            {server.skipped && (
              <p className="pia-settings__warning pia-prose">
                <Codicon name="circle-slash" /> {importSkipText(server.skipped.reason, server.skipped.suggestedUrl)}
              </p>
            )}
            {server.warnings.map((warning) => (
              <p key={`${warning.code}:${warning.detail ?? ""}`} className="pia-settings__hint pia-prose">
                <Codicon name="info" /> {importWarningText(warning.code, warning.detail)}
              </p>
            ))}
            {server.requiredEnv.map((env) => (
              <p key={env.name} className="pia-settings__hint pia-prose">
                <Codicon name="key" /> {l10n.t("Needs the environment variable {0}.", env.name)}
              </p>
            ))}
          </li>
        ))}
      </ul>
      <div className="pia-settings__row">
        <div className="pia-settings__inline-label">
          <span aria-hidden="true">{l10n.t("Add to")}</span>
          <Select<McpScope>
            label={l10n.t("Where to add the servers")}
            value={scope}
            options={[
              { value: "global", label: l10n.t("User mcp.json (all projects)") },
              ...(trusted && hasFolder
                ? [{ value: "project" as const, label: l10n.t("This project's .pi/mcp.json") }]
                : []),
            ]}
            onChange={setScope}
          />
        </div>
        <Button
          size="sm"
          variant="primary"
          busy={busy}
          disabled={busy || disabled || picked.length === 0}
          onClick={() => void submit()}
        >
          {l10n.t("Review diff and import")}
        </Button>
      </div>
    </li>
  );
}
