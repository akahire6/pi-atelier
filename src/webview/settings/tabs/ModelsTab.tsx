// Models tab: detected servers (scan, add endpoint, keys, add models), the models.json table (drafts until "Review
// diff and save"), health and deep checks with suggested compat fixes, and small-context tuning offers.

import type { ConfiguredModel, DetectedModel } from "@shared/models";
import type { EndpointVM } from "@shared/protocol/settings";
import * as l10n from "@vscode/l10n";
import { type FormEvent, useId, useState } from "react";
import { Badge, Banner, Button, Codicon, EmptyState, IconButton, Spinner, TextInput } from "../../ui";
import { useBusy, useClient, useFormat, useRun, useSettings, useShallow, useSnap } from "../context";
import { currentDefaultKey, isModelDirty, parsePositiveInt, proposalsForModel } from "../drafts";
import { useProposeAndReview } from "../flow";
import {
  compatReasonText,
  endpointSourceText,
  endpointStatusText,
  healthText,
  modelWarningText,
  serverKindLabel,
} from "../labels";
import { Mono, SecretField, Section } from "../parts";

const KEY_REF = /^(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|!.+)$/;

export function ModelsTab() {
  return (
    <div className="pia-settings__tab">
      <DetectedServers />
      <ConfiguredModels />
      <TuningOffers />
    </div>
  );
}

// ---- Detected servers ---------------------------------------------------------------------------------

function DetectedServers() {
  const client = useClient();
  const run = useRun();
  const endpoints = useSnap((s) => s.models.endpoints);
  const detecting = useSnap((s) => s.models.detecting) || false;
  const busy = useBusy("models.detect");
  return (
    <Section
      title={l10n.t("Detected local servers")}
      description={l10n.t(
        "Pi Atelier looks at the usual local ports and at the endpoints you add. For a server behind an SSH tunnel, add the forwarded port.",
      )}
      actions={
        <Button
          icon="refresh"
          size="sm"
          busy={detecting || busy}
          disabled={detecting || busy}
          onClick={() => void run("models.detect", () => client.request("models.detect", {}))}
        >
          {l10n.t("Scan again")}
        </Button>
      }
    >
      {endpoints.length === 0 ? (
        <p className="pia-settings__hint pia-prose">
          {l10n.t("No servers checked yet. Scan to look for llama.cpp, Ollama, LM Studio and vLLM.")}
        </p>
      ) : (
        <ul className="pia-settings__list">
          {endpoints.map((endpoint) => (
            <EndpointRow key={endpoint.origin} endpoint={endpoint} />
          ))}
        </ul>
      )}
      <AddEndpointForm />
    </Section>
  );
}

function endpointIcon(endpoint: EndpointVM): { name: string; tone: string } {
  switch (endpoint.status) {
    case "ok":
      return { name: "pass-filled", tone: "success" };
    case "needs-key":
      return { name: "key", tone: "warning" };
    case "not-model-server":
      return { name: "circle-slash", tone: "muted" };
    default:
      return { name: "circle-outline", tone: "muted" };
  }
}

function EndpointRow({ endpoint }: { endpoint: EndpointVM }) {
  const client = useClient();
  const run = useRun();
  const [adding, setAdding] = useState(false);
  const icon = endpointIcon(endpoint);
  const general = endpoint.warnings.filter((w) => !w.modelId);
  return (
    <li className="pia-settings__item" data-status={endpoint.status}>
      <div className="pia-settings__item-head">
        {endpoint.status === "probing" ? (
          <Spinner />
        ) : (
          <Codicon name={icon.name} className="pia-settings__status-icon" data-tone={icon.tone} />
        )}
        <strong>{endpoint.kind ? serverKindLabel(endpoint.kind) : l10n.t("Server")}</strong>
        <Mono>{endpoint.origin}</Mono>
        <span className="pia-muted">{endpointStatusText(endpoint)}</span>
        {endpoint.router && <Badge tone="outline">{l10n.t("router mode")}</Badge>}
        <Badge tone="outline">{endpointSourceText(endpoint.source)}</Badge>
        <span className="pia-settings__spacer" />
        {endpoint.status === "ok" && endpoint.models.length > 0 && (
          <Button size="sm" variant={adding ? "ghost" : "secondary"} icon="add" onClick={() => setAdding(!adding)}>
            {l10n.t("Add…")}
          </Button>
        )}
        {endpoint.source === "user" && (
          <IconButton
            icon="trash"
            variant="danger"
            label={l10n.t("Remove endpoint {0}", endpoint.origin)}
            onClick={() =>
              void run(`endpoint:${endpoint.origin}`, () =>
                client.request("models.removeEndpoint", { origin: endpoint.origin }),
              )
            }
          />
        )}
      </div>
      {endpoint.existingProviderIds.length > 0 && (
        <p className="pia-settings__hint">
          {l10n.t("Already in models.json as {0}", endpoint.existingProviderIds.join(", "))}
        </p>
      )}
      {general.map((warning) => (
        <p key={warning.code} className="pia-settings__warning pia-prose">
          <Codicon name="warning" /> {modelWarningText(warning.code)}
        </p>
      ))}
      {(endpoint.status === "needs-key" || endpoint.hasKey) && <EndpointKey endpoint={endpoint} />}
      {adding && <AddModelsForm endpoint={endpoint} onDone={() => setAdding(false)} />}
    </li>
  );
}

function EndpointKey({ endpoint }: { endpoint: EndpointVM }) {
  const client = useClient();
  const run = useRun();
  const busy = useBusy(`key:${endpoint.origin}`);
  if (endpoint.hasKey) {
    return (
      <div className="pia-settings__row">
        <Badge tone="success" icon="lock">
          {l10n.t("API key stored in VS Code's secret storage")}
        </Badge>
        <Button
          size="sm"
          variant="danger"
          busy={busy}
          onClick={() =>
            void run(`key:${endpoint.origin}`, () =>
              client.request("models.clearEndpointKey", { origin: endpoint.origin }),
            )
          }
        >
          {l10n.t("Remove key")}
        </Button>
      </div>
    );
  }
  return (
    <SecretField
      label={l10n.t("API key for {0}", endpoint.origin)}
      busy={busy}
      onSave={async (key) => {
        const reply = await run(`key:${endpoint.origin}`, () =>
          client.request("models.setEndpointKey", { origin: endpoint.origin, key }),
        );
        if (!reply) return false;
        if (reply.endpoint.status === "needs-key")
          client.actions.notify("warning", l10n.t("The server still refuses the key."));
        return true;
      }}
    />
  );
}

function AddEndpointForm() {
  const client = useClient();
  const run = useRun();
  const busy = useBusy("models.addEndpoint");
  const [url, setUrl] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (url.trim() === "") return;
    const reply = await run("models.addEndpoint", () => client.request("models.addEndpoint", { url: url.trim() }));
    if (!reply) return;
    setUrl("");
    const endpoint = reply.endpoint;
    client.actions.notify(
      endpoint.status === "ok" ? "success" : "warning",
      endpoint.status === "ok"
        ? l10n.t("Found {0} at {1}.", serverKindLabel(endpoint.kind), endpoint.origin)
        : l10n.t("{0}: {1}", endpoint.origin, endpointStatusText(endpoint)),
    );
  };
  return (
    <form className="pia-settings__inline-form" onSubmit={(event) => void submit(event)}>
      <TextInput
        aria-label={l10n.t("Endpoint URL")}
        placeholder={l10n.t("http://127.0.0.1:8002 (for example an SSH tunnel)")}
        value={url}
        spellCheck={false}
        onChange={(event) => setUrl(event.currentTarget.value)}
      />
      <Button type="submit" size="sm" icon="add" busy={busy} disabled={busy || url.trim() === ""}>
        {l10n.t("Add endpoint")}
      </Button>
    </form>
  );
}

function modelFacts(model: DetectedModel, integer: (n: number) => string): string[] {
  const facts: string[] = [];
  if (model.contextWindow !== undefined) facts.push(l10n.t("context {0}", integer(model.contextWindow)));
  if (model.vision) facts.push(l10n.t("image input"));
  if (model.reasoning.mode === "effort" || model.reasoning.mode === "chat-template") facts.push(l10n.t("thinking"));
  if (model.tools === false) facts.push(l10n.t("no tool calls"));
  return facts;
}

function AddModelsForm({ endpoint, onDone }: { endpoint: EndpointVM; onDone(): void }) {
  const client = useClient();
  const format = useFormat();
  const proposeAndReview = useProposeAndReview();
  const busy = useBusy(`add:${endpoint.origin}`);
  const [selected, setSelected] = useState<string[]>(() =>
    endpoint.models.filter((m) => m.loaded !== false).map((m) => m.id),
  );
  const [contexts, setContexts] = useState<Record<string, string>>({});
  const [keyRef, setKeyRef] = useState("");
  const [missing, setMissing] = useState<string[]>([]);
  const keyRefId = useId();
  const keyHintId = useId();
  // The server needs a key and the models go to a new provider: say how Pi gets it, or Pi sends a placeholder that
  // the server refuses. A provider that already points at the server keeps its own key.
  const askKey = endpoint.hasKey && endpoint.existingProviderIds.length === 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (selected.length === 0) return;
    const contextWindows: Record<string, number> = {};
    for (const model of endpoint.models.filter((m) => selected.includes(m.id))) {
      const typed = contexts[model.id];
      if (typed === undefined || typed.trim() === "") continue;
      const value = parsePositiveInt(typed);
      if (value === undefined) {
        client.actions.notify("error", l10n.t("{0}: enter a whole number greater than 0.", model.id));
        return;
      }
      contextWindows[model.id] = value;
    }
    const ref = keyRef.trim();
    if (askKey && ref === "") {
      client.actions.notify("error", l10n.t("Enter how Pi gets the API key ($NAME or !command)."));
      return;
    }
    if (ref !== "" && !KEY_REF.test(ref)) {
      client.actions.notify("error", l10n.t("Enter $NAME (an environment variable) or !command."));
      return;
    }
    const reply = await proposeAndReview(`add:${endpoint.origin}`, () =>
      client.request("models.proposeAdd", {
        origin: endpoint.origin,
        modelIds: selected,
        ...(Object.keys(contextWindows).length > 0 ? { contextWindows } : {}),
        ...(askKey && ref !== "" ? { apiKeyRef: ref } : {}),
      }),
    );
    if (!reply) return;
    setMissing(reply.missingContextWindow);
    if (reply.missingContextWindow.length > 0) {
      client.actions.notify(
        "warning",
        l10n.t("Enter the context length for: {0}", reply.missingContextWindow.join(", ")),
      );
      return;
    }
    if (!reply.proposal) client.actions.notify("info", l10n.t("These models are already in models.json."));
    onDone();
  };

  return (
    <form className="pia-settings__subform" onSubmit={(event) => void submit(event)}>
      <fieldset className="pia-settings__fieldset">
        <legend>{l10n.t("Models to add")}</legend>
        {endpoint.models.map((model) => {
          const checked = selected.includes(model.id);
          const warnings = endpoint.warnings.filter((w) => w.modelId === model.id);
          const needsContext = model.contextWindow === undefined;
          return (
            <div
              key={model.id}
              className="pia-settings__pick"
              data-missing={missing.includes(model.id) ? "" : undefined}
            >
              <label className="pia-settings__check">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => {
                    const on = event.currentTarget.checked;
                    setSelected((current) => (on ? [...current, model.id] : current.filter((id) => id !== model.id)));
                  }}
                />
                <Mono>{model.id}</Mono>
              </label>
              <span className="pia-muted">{modelFacts(model, format.integer).join(" · ")}</span>
              {model.loaded === false && <Badge tone="outline">{l10n.t("Not loaded")}</Badge>}
              {needsContext && (
                <TextInput
                  className="pia-settings__number"
                  inputMode="numeric"
                  aria-label={l10n.t("Context length for {0}", model.id)}
                  placeholder={
                    model.trainingContextWindow
                      ? l10n.t("Trained maximum: {0}", format.integer(model.trainingContextWindow))
                      : "32768"
                  }
                  value={contexts[model.id] ?? ""}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setContexts((current) => ({ ...current, [model.id]: value }));
                  }}
                />
              )}
              {warnings.map((warning) => (
                <p key={warning.code} className="pia-settings__warning pia-prose">
                  <Codicon name="warning" /> {modelWarningText(warning.code)}
                </p>
              ))}
            </div>
          );
        })}
      </fieldset>
      <p className="pia-settings__hint pia-prose">
        {l10n.t(
          "The context length is the one the server runs with now, never its trained maximum. Enter it where the server does not report it.",
        )}
      </p>
      {askKey && (
        <div className="pia-settings__field">
          <label htmlFor={keyRefId}>{l10n.t("How Pi gets the API key (required)")}</label>
          <TextInput
            id={keyRefId}
            required
            aria-required="true"
            aria-describedby={keyHintId}
            spellCheck={false}
            placeholder="$LOCAL_LLM_API_KEY"
            value={keyRef}
            onChange={(event) => setKeyRef(event.currentTarget.value)}
          />
          <span id={keyHintId} className="pia-settings__hint pia-prose">
            {l10n.t(
              "The key you stored is used only by this view. Pi reads models.json, so give it an environment variable ($NAME) or a command that prints the key (!command), for example !cat ~/keys/server.txt.",
            )}
          </span>
        </div>
      )}
      <div className="pia-settings__row">
        <Button type="submit" variant="primary" busy={busy} disabled={busy || selected.length === 0}>
          {l10n.t("Review diff and save")}
        </Button>
        <Button onClick={onDone}>{l10n.t("Cancel")}</Button>
      </div>
    </form>
  );
}

// ---- Configured models --------------------------------------------------------------------------------

function ConfiguredModels() {
  const client = useClient();
  const run = useRun();
  const file = useSnap((s) => s.models.file);
  const configured = useSnap((s) => s.models.configured);
  // One radio group per page (the state gallery renders several pages in one document).
  const defaultGroup = useId();
  return (
    <Section
      title={l10n.t("Configured models")}
      description={
        <>
          {l10n.t("Pi and the Pi CLI read this file:")} <Mono>{file.path}</Mono>
        </>
      }
      actions={
        <Button
          size="sm"
          icon="go-to-file"
          disabled={!file.exists}
          onClick={() => void run("open:models", () => client.request("file.open", { kind: "models.json" }))}
        >
          {l10n.t("Open models.json")}
        </Button>
      }
    >
      {file.parseError && (
        <Banner tone="error" live="none" title={l10n.t("models.json could not be read, so it is not edited here.")}>
          <Mono>{file.parseError}</Mono>
        </Banner>
      )}
      {configured.length === 0 ? (
        <EmptyState icon="server-process" title={l10n.t("No models yet")}>
          {l10n.t("Add models from a detected server above.")}
        </EmptyState>
      ) : (
        <div className="pia-settings__table-wrap">
          <table className="pia-settings__table">
            <thead>
              <tr>
                <th scope="col">{l10n.t("Model")}</th>
                <th scope="col">{l10n.t("Context window")}</th>
                <th scope="col">{l10n.t("Max output")}</th>
                <th scope="col">
                  {l10n.t({ message: "Thinking", comment: ["Table column: the model can think (reasoning)"] })}
                </th>
                <th scope="col">{l10n.t("Image input")}</th>
                <th scope="col">{l10n.t("Default")}</th>
                <th scope="col">
                  <span className="pia-sr-only">{l10n.t("Actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {configured.map((model) => (
                <ModelRow
                  key={model.key}
                  model={model}
                  readOnly={Boolean(file.parseError)}
                  defaultGroup={defaultGroup}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function ModelRow({
  model,
  readOnly,
  defaultGroup,
}: {
  model: ConfiguredModel;
  readOnly: boolean;
  /** `name` of the "default model" radio group. */
  defaultGroup: string;
}) {
  const client = useClient();
  const run = useRun();
  const proposeAndReview = useProposeAndReview();
  const draft = useSettings((s) => s.drafts.models[model.key]);
  const chosenDefault = useSettings((s) => s.drafts.defaultModel);
  const savedDefault = useSnap((s) => currentDefaultKey(s));
  const pending = useSnap(useShallow((s) => proposalsForModel(s.proposals, model.key).map((p) => p.id)));
  const hasChecks = useSnap(
    (s) => model.key in s.models.health || model.key in s.models.deepChecks || s.models.checking.includes(model.key),
  );
  const healthBusy = useBusy(`health:${model.key}`);
  const dirty = isModelDirty(model, draft);
  const isDefault = (chosenDefault ?? savedDefault) === model.key;
  const ctx = draft?.contextWindow ?? (model.contextWindow === undefined ? "" : String(model.contextWindow));
  const max = draft?.maxTokens ?? (model.maxTokens === undefined ? "" : String(model.maxTokens));

  return (
    <>
      <tr data-dirty={dirty ? "" : undefined}>
        <th scope="row" className="pia-settings__model-name">
          <Mono>{model.key}</Mono>
          {model.name && <div className="pia-muted">{model.name}</div>}
          <div className="pia-settings__badges">
            {!model.local && <Badge tone="outline">{l10n.t("remote")}</Badge>}
            {dirty && <Badge tone="warning">{l10n.t("Edited")}</Badge>}
            {pending.length > 0 && <Badge tone="info">{l10n.t("Change waiting")}</Badge>}
          </div>
        </th>
        <td>
          <TextInput
            className="pia-settings__number"
            inputMode="numeric"
            aria-label={l10n.t("Context window of {0}", model.key)}
            placeholder="128000"
            disabled={readOnly}
            value={ctx}
            onChange={(event) => client.actions.setModelDraft(model.key, { contextWindow: event.currentTarget.value })}
          />
        </td>
        <td>
          <TextInput
            className="pia-settings__number"
            inputMode="numeric"
            aria-label={l10n.t("Max output tokens of {0}", model.key)}
            disabled={readOnly}
            value={max}
            onChange={(event) => client.actions.setModelDraft(model.key, { maxTokens: event.currentTarget.value })}
          />
        </td>
        <td>
          <input
            type="checkbox"
            aria-label={l10n.t("Thinking for {0}", model.key)}
            disabled={readOnly}
            checked={draft?.reasoning ?? model.reasoning}
            onChange={(event) => client.actions.setModelDraft(model.key, { reasoning: event.currentTarget.checked })}
          />
        </td>
        <td>
          <input
            type="checkbox"
            aria-label={l10n.t("Image input for {0}", model.key)}
            disabled={readOnly}
            checked={draft?.vision ?? model.vision}
            onChange={(event) => client.actions.setModelDraft(model.key, { vision: event.currentTarget.checked })}
          />
        </td>
        <td>
          <input
            type="radio"
            name={defaultGroup}
            aria-label={l10n.t("Default model: {0}", model.key)}
            checked={isDefault}
            onChange={() => client.actions.setDefaultDraft(model.key === savedDefault ? undefined : model.key)}
          />
        </td>
        <td className="pia-settings__actions">
          <span className="pia-settings__action-group">
            <Button
              size="sm"
              busy={healthBusy}
              onClick={() =>
                void run(`health:${model.key}`, () => client.request("models.checkHealth", { modelKey: model.key }))
              }
            >
              {l10n.t("Test")}
            </Button>
            {dirty && (
              <IconButton
                icon="discard"
                label={l10n.t("Undo the edits of {0}", model.key)}
                onClick={() => client.actions.clearModelDraft(model.key)}
              />
            )}
            <IconButton
              icon="trash"
              label={l10n.t("Remove {0}", model.key)}
              disabled={readOnly}
              onClick={() =>
                void proposeAndReview(`remove:${model.key}`, () =>
                  client.request("models.proposeRemove", { modelKey: model.key }),
                )
              }
            />
          </span>
        </td>
      </tr>
      {hasChecks && (
        <tr className="pia-settings__details-row">
          <td colSpan={7}>
            <ModelChecks model={model} />
          </td>
        </tr>
      )}
    </>
  );
}

function ModelChecks({ model }: { model: ConfiguredModel }) {
  const client = useClient();
  const run = useRun();
  const format = useFormat();
  const proposeAndReview = useProposeAndReview();
  const health = useSnap((s) => s.models.health[model.key]);
  const deep = useSnap((s) => s.models.deepChecks[model.key]);
  const checking = useSnap((s) => s.models.checking.includes(model.key));
  const ms = (value: number) => format.duration(value);
  const facts: string[] = [];
  if (deep?.ttftMs !== undefined) facts.push(l10n.t("first token {0}", ms(deep.ttftMs)));
  if (deep?.tokensPerSecond !== undefined)
    facts.push(l10n.t("{0} tok/s", format.integer(Math.round(deep.tokensPerSecond))));
  if (deep?.toolCallOk !== undefined)
    facts.push(deep.toolCallOk ? l10n.t("tool calls work") : l10n.t("tool call failed"));
  if (deep?.reasoningSeparated === false) facts.push(l10n.t("thinking arrives inside the answer text"));
  if (deep?.usageReported === false) facts.push(l10n.t("no token usage reported"));

  return (
    <div className="pia-settings__checks">
      {health && (
        <p className="pia-settings__check-line" data-state={health.state}>
          <Codicon
            name={health.state === "ok" ? "pass" : health.state === "unknown" ? "circle-outline" : "warning"}
            className="pia-settings__status-icon"
            data-tone={health.state === "ok" ? "success" : health.state === "unknown" ? "muted" : "warning"}
          />{" "}
          {healthText(health, format.integer)}
          {health.state === "ctx-drift" && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => client.actions.setModelDraft(model.key, { contextWindow: String(health.actual) })}
            >
              {l10n.t("Use {0}", format.integer(health.actual))}
            </Button>
          )}
        </p>
      )}
      <div className="pia-settings__row">
        <Button
          size="sm"
          icon="pulse"
          busy={checking}
          disabled={checking}
          onClick={() =>
            void run(`deep:${model.key}`, () => client.request("models.deepCheck", { modelKey: model.key }))
          }
        >
          {l10n.t("Deep check")}
        </Button>
        <span className="pia-settings__hint">{l10n.t("Sends two short requests to the model (uses the GPU).")}</span>
      </div>
      {checking && (
        <p className="pia-settings__check-line" role="status">
          <Spinner /> {l10n.t("Sending two short requests to the model…")}
        </p>
      )}
      {deep && !checking && (
        <div className="pia-settings__check-line" data-state={deep.ok ? "ok" : "problems"}>
          <p>
            <Codicon
              name={deep.ok ? "pass" : "warning"}
              className="pia-settings__status-icon"
              data-tone={deep.ok ? "success" : "warning"}
            />{" "}
            {deep.ok ? l10n.t("Deep check passed") : l10n.t("Deep check found problems")}
            {facts.length > 0 && <span className="pia-muted"> · {facts.join(" · ")}</span>}
          </p>
          {deep.error && <Mono>{deep.error}</Mono>}
          {deep.suggestions.length > 0 && (
            <div className="pia-settings__suggestions">
              <p>{l10n.t("Suggested compatibility settings (nothing changes until you save them):")}</p>
              <ul>
                {deep.suggestions.map((suggestion) => (
                  <li key={suggestion.field}>
                    <Mono>
                      {suggestion.field}: {JSON.stringify(suggestion.value)}
                    </Mono>{" "}
                    — {compatReasonText(suggestion.reason)}
                  </li>
                ))}
              </ul>
              <Button
                size="sm"
                onClick={() =>
                  void proposeAndReview(`compat:${model.key}`, () =>
                    client.request("models.proposeCompat", {
                      modelKey: model.key,
                      fields: deep.suggestions.map((s) => s.field),
                    }),
                  )
                }
              >
                {l10n.t("Review suggested changes")}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Tuning -------------------------------------------------------------------------------------------

function TuningOffers() {
  const client = useClient();
  const format = useFormat();
  const proposeAndReview = useProposeAndReview();
  const tuning = useSnap((s) => s.models.tuning);
  if (tuning.length === 0) return null;
  return (
    <Section
      title={l10n.t("Small context windows")}
      description={l10n.t(
        "Pi's default compaction keeps more history than these models can hold, so it would compact again and again. The change goes into Pi's settings.json, so the Pi CLI uses it too.",
      )}
    >
      <ul className="pia-settings__list">
        {tuning.map((offer) => (
          <li key={offer.modelKey} className="pia-settings__item">
            <div className="pia-settings__item-head">
              <Mono>{offer.modelKey}</Mono>
              <span className="pia-muted">{l10n.t("{0}-token context", format.integer(offer.contextWindow))}</span>
              <span className="pia-settings__spacer" />
              <Button
                size="sm"
                onClick={() =>
                  void proposeAndReview(`tuning:${offer.modelKey}`, () =>
                    client.request("models.proposeTuning", { modelKey: offer.modelKey, scope: "pi-settings" }),
                  )
                }
              >
                {l10n.t("Review change")}
              </Button>
            </div>
            <p className="pia-settings__hint">
              {l10n.t(
                "Reserve {0} (now {1}) · keep recent {2} (now {3})",
                format.integer(offer.proposed.reserveTokens),
                format.integer(offer.current.reserveTokens),
                format.integer(offer.proposed.keepRecentTokens),
                format.integer(offer.current.keepRecentTokens),
              )}
            </p>
          </li>
        ))}
      </ul>
    </Section>
  );
}
