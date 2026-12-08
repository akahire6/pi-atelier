// Web search tab: Pi Atelier's own web_search / web_fetch tools. These are VS Code settings and SecretStorage, so
// changes apply at once (no Pi files involved). Keys are entered here and never shown again: only "set or not".

import type { SettingsIntentRequest } from "@shared/protocol/settings";
import {
  type BraveMode,
  type LocalFetchPolicy,
  WEB_PROVIDER_NAMES,
  WEB_PROVIDERS,
  type WebProviderId,
} from "@shared/web";
import * as l10n from "@vscode/l10n";
import { type FormEvent, useId, useState } from "react";
import { Badge, Banner, Button, Codicon, IconButton, Spinner, TextInput } from "../../ui";
import { useBusy, useClient, useFormat, useRun, useSnap } from "../context";
import { localFetchLabel, webTestFailureText } from "../labels";
import { Checkbox, Mono, SecretField, Section, Select } from "../parts";

type KeyedProvider = Exclude<WebProviderId, "searxng">;
const KEYED: readonly KeyedProvider[] = ["brave", "tavily", "exa"];

export function WebTab() {
  const shadowedBy = useSnap((s) => s.web.shadowedBy);
  const duplicate = useSnap((s) => s.web.duplicateOfMcpPreset);
  return (
    <div className="pia-settings__tab">
      {shadowedBy && (
        <Banner tone="info" live="none" title={l10n.t("{0} already provides web_search and web_fetch", shadowedBy)}>
          {l10n.t("Pi Atelier's web tools stay off while it is installed.")}
        </Banner>
      )}
      {duplicate && (
        <Banner tone="warning" live="none" title={l10n.t("Two search tools")}>
          {l10n.t(
            "The Brave Search MCP server is installed too, so the model sees two search tools. Small models choose better with one: turn web search off here, or remove the MCP server.",
          )}
        </Banner>
      )}
      <Provider />
      <Keys />
      <Test />
      <Fetching />
    </div>
  );
}

function useUpdate() {
  const client = useClient();
  const run = useRun();
  return (payload: SettingsIntentRequest<"web.update">) =>
    run("web.update", () => client.request("web.update", payload));
}

function Provider() {
  const update = useUpdate();
  const enabled = useSnap((s) => s.web.enabled);
  const provider = useSnap((s) => s.web.provider);
  const braveMode = useSnap((s) => s.web.braveMode);
  const keys = useSnap((s) => s.web.keys);
  const searxngUrl = useSnap((s) => s.web.searxngUrl);
  // A radio group per page (the state gallery renders several pages in one document).
  const group = useId();
  return (
    <Section
      title={l10n.t("Web search")}
      description={l10n.t(
        "Gives the agent web_search and web_fetch. Results are marked as external content, and fetching a page the model made up asks first.",
      )}
    >
      <Checkbox
        checked={enabled}
        label={l10n.t("Give the agent web search")}
        onChange={(value) => void update({ enabled: value })}
      />
      <fieldset className="pia-settings__fieldset" disabled={!enabled}>
        <legend>{l10n.t("Search provider")}</legend>
        {WEB_PROVIDERS.map((id) => {
          const status =
            id === "searxng"
              ? searxngUrl
                ? l10n.t("Self-hosted: {0}", searxngUrl)
                : l10n.t("Needs the URL of your instance")
              : keys[id].set
                ? l10n.t("Key set")
                : l10n.t("No key yet");
          return (
            <label key={id} className="pia-settings__radio">
              <input
                type="radio"
                name={group}
                value={id}
                checked={provider === id}
                onChange={() => void update({ provider: id })}
              />
              <span>{WEB_PROVIDER_NAMES[id]}</span>
              {id === "brave" && <Badge tone="outline">{l10n.t("default")}</Badge>}
              <span className="pia-muted">{status}</span>
            </label>
          );
        })}
      </fieldset>
      {provider === "brave" && (
        <div className="pia-settings__inline-label">
          <span aria-hidden="true">{l10n.t("Brave endpoint")}</span>
          <Select<BraveMode>
            label={l10n.t("Brave endpoint")}
            value={braveMode}
            disabled={!enabled}
            options={[
              { value: "web", label: l10n.t("Web Search (titles and snippets)") },
              { value: "llm-context", label: l10n.t("LLM Context (page extracts, capped)") },
            ]}
            onChange={(value) => void update({ braveMode: value })}
          />
        </div>
      )}
      {provider === "searxng" && <SearxngUrl />}
    </Section>
  );
}

function SearxngUrl() {
  const update = useUpdate();
  const current = useSnap((s) => s.web.searxngUrl) ?? "";
  const busy = useBusy("web.update");
  const [url, setUrl] = useState(current);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void update({ searxngUrl: url.trim() });
  };
  return (
    <form className="pia-settings__field" onSubmit={submit}>
      <span>{l10n.t("SearXNG URL")}</span>
      <span className="pia-settings__inline-form">
        <TextInput
          aria-label={l10n.t("SearXNG URL")}
          placeholder="http://127.0.0.1:8888"
          spellCheck={false}
          value={url}
          onChange={(event) => setUrl(event.currentTarget.value)}
        />
        <Button type="submit" size="sm" busy={busy} disabled={busy || url.trim() === current}>
          {l10n.t("Save")}
        </Button>
      </span>
      <span className="pia-settings__hint pia-prose">
        {l10n.t('Its settings.yml must list "json" in search.formats.')}
      </span>
    </form>
  );
}

function Keys() {
  const client = useClient();
  const run = useRun();
  const keys = useSnap((s) => s.web.keys);
  return (
    <Section
      title={l10n.t("API keys")}
      description={l10n.t(
        "Stored in VS Code's secret storage and given only to Pi Atelier's web tools, which remove them from the environment so the agent's commands cannot read them. A stored key is never shown again.",
      )}
    >
      <ul className="pia-settings__list">
        {KEYED.map((id) => {
          const status = keys[id];
          const name = WEB_PROVIDER_NAMES[id];
          return (
            <li key={id} className="pia-settings__item">
              <div className="pia-settings__item-head">
                <strong>{name}</strong>
                {status.set ? (
                  <Badge tone="success" icon="lock">
                    {status.source === "environment"
                      ? l10n.t("Key from the environment")
                      : l10n.t("Key stored in secret storage")}
                  </Badge>
                ) : (
                  <Badge tone="outline">{l10n.t("No key")}</Badge>
                )}
                <span className="pia-settings__spacer" />
                {status.set && status.source === "secret-storage" && (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => void run(`webkey:${id}`, () => client.request("web.clearKey", { provider: id }))}
                  >
                    {l10n.t("Remove key")}
                  </Button>
                )}
              </div>
              <SecretField
                label={l10n.t("{0} API key", name)}
                saveLabel={status.set ? l10n.t("Replace key") : l10n.t("Save key")}
                onSave={async (key) =>
                  Boolean(await run(`webkey:${id}`, () => client.request("web.setKey", { provider: id, key })))
                }
              />
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function Test() {
  const client = useClient();
  const run = useRun();
  const format = useFormat();
  const provider = useSnap((s) => s.web.provider);
  const test = useSnap((s) => s.web.test);
  const busy = useBusy("web.test");
  const running = busy || test?.state === "running";
  const name = WEB_PROVIDER_NAMES[test?.provider ?? provider];
  return (
    <Section
      title={l10n.t("Test")}
      actions={
        <Button
          size="sm"
          icon="search"
          busy={running}
          disabled={running}
          onClick={() => void run("web.test", () => client.request("web.test", { provider }))}
        >
          {l10n.t("Test search")}
        </Button>
      }
    >
      <p className="pia-settings__hint pia-prose">
        {l10n.t("Runs one real search with {0} and the stored key.", WEB_PROVIDER_NAMES[provider])}
      </p>
      {test && (
        <p className="pia-settings__check-line" role="status" data-state={test.state}>
          {test.state === "running" ? (
            <>
              <Spinner /> {l10n.t("Searching with {0}…", name)}
            </>
          ) : test.state === "ok" ? (
            <>
              <Codicon name="pass" className="pia-settings__status-icon" data-tone="success" />{" "}
              {test.resultCount === 1
                ? l10n.t("{0} answered in {1} with 1 result.", name, format.duration(test.latencyMs ?? 0))
                : l10n.t(
                    "{0} answered in {1} with {2} results.",
                    name,
                    format.duration(test.latencyMs ?? 0),
                    format.integer(test.resultCount ?? 0),
                  )}
            </>
          ) : (
            <>
              <Codicon name="error" className="pia-settings__status-icon" data-tone="error" />{" "}
              {webTestFailureText(test.message, name)}
            </>
          )}
        </p>
      )}
    </Section>
  );
}

function Fetching() {
  const update = useUpdate();
  const policy = useSnap((s) => s.web.allowLocalFetch);
  const domains = useSnap((s) => s.web.allowedDomains);
  const busy = useBusy("web.update");
  const [domain, setDomain] = useState("");
  const add = (event: FormEvent) => {
    event.preventDefault();
    const value = domain.trim();
    if (value === "" || domains.includes(value.toLowerCase())) return;
    void update({ allowedDomains: [...domains, value] }).then((ok) => {
      if (ok) setDomain("");
    });
  };
  return (
    <Section title={l10n.t("Fetching pages")}>
      <div className="pia-settings__inline-label">
        <span aria-hidden="true">{l10n.t("Local and private addresses")}</span>
        <Select<LocalFetchPolicy>
          label={l10n.t("Local and private addresses")}
          value={policy}
          options={(["never", "ask", "always"] as const).map((value) => ({ value, label: localFetchLabel(value) }))}
          onChange={(value) => void update({ allowLocalFetch: value })}
        />
      </div>
      <p className="pia-settings__hint pia-prose">
        {l10n.t(
          "For example a dev server on localhost or a router page. In an untrusted workspace only your user settings count.",
        )}
      </p>
      <div className="pia-settings__field">
        <span>{l10n.t("Domains fetched without asking")}</span>
        {domains.length === 0 ? (
          <span className="pia-settings__hint">
            {l10n.t("None. Pages the model has not seen in a result ask first.")}
          </span>
        ) : (
          <ul className="pia-settings__chips">
            {domains.map((item) => (
              <li key={item} className="pia-settings__chip">
                <Mono>{item}</Mono>
                <IconButton
                  icon="close"
                  label={l10n.t("Remove {0}", item)}
                  tooltip={false}
                  onClick={() => void update({ allowedDomains: domains.filter((d) => d !== item) })}
                />
              </li>
            ))}
          </ul>
        )}
        <form className="pia-settings__inline-form" onSubmit={add}>
          <TextInput
            aria-label={l10n.t("Domain to allow")}
            placeholder="docs.python.org"
            spellCheck={false}
            value={domain}
            onChange={(event) => setDomain(event.currentTarget.value)}
          />
          <Button type="submit" size="sm" icon="add" busy={busy} disabled={busy || domain.trim() === ""}>
            {l10n.t("Add domain")}
          </Button>
        </form>
      </div>
    </Section>
  );
}
