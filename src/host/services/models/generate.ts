// models.json (and the default model in settings.json) as proposals (docs/design/services.md §3.2, §3.3).
//
// Public API (pure: they take the current file snapshot and return a ConfigProposal; nothing is written)
//   parseModelsJson(text)                    → { ok, json } | { ok: false, error }   (Pi's syntax, block comments refused)
//   splitModelKey(key, json?)                "provider/model/id" → { providerId, modelId }
//   proposeAddModels(input)                  detected models → new provider, or new models in the provider that
//                                            already points at the same server (never renamed or rewritten)
//   proposeModelEdit(input)                  contextWindow / maxTokens / name / reasoning / vision of one model
//   proposeModelRemove(input)
//   proposeCompatChanges(input)              apply deep-check suggestions (model-level compat)
//   proposeDefaultModel(input)               settings.json defaultProvider / defaultModel
//   driftChanges(model, actual)              the edit that resolves a `ctx-drift` health result
//
// Results are `{ ok: true, proposal }` or `{ ok: false, code }`; codes are stable and localized by the UI.
// No `vscode` import.

import { defaultMaxTokens } from "@shared/budget";
import {
  API_KEY_REF_REQUIRED,
  type CompatSuggestion,
  type ConfiguredModel,
  type DetectedModel,
  endpointKey,
  findProvidersByEndpoint,
  type GenerateProviderInput,
  generateProviderEntry,
  type ModelKey,
  type ModelsJson,
  type ModelsJsonModel,
  type ModelsJsonProvider,
  type ModelWarning,
  modelKey,
  type ServerKind,
} from "@shared/models";
import type { ConfigFileKind, ConfigProposal, ConfigTarget, ProposalSummaryItem } from "@shared/proposals";
import type { ConfigFileSnapshot } from "../config/apply";
import {
  applyJsonEdits,
  buildProposal,
  type ConfigParseError,
  type JsonEdit,
  parseConfigText,
} from "../config/jsoncEdit";

export type ProposalErrorCode = "parse-error" | "not-found" | "invalid-input" | "no-change";

export type ProposalOutcome =
  | { ok: true; proposal: ConfigProposal }
  | { ok: false; code: ProposalErrorCode; message?: string; parseError?: ConfigParseError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseModelsJson(text: string): { ok: true; json: ModelsJson } | { ok: false; error: ConfigParseError } {
  const parsed = parseConfigText(text, "jsonc");
  return parsed.ok ? { ok: true, json: parsed.value as ModelsJson } : { ok: false, error: parsed.error };
}

function targetOf(file: ConfigFileSnapshot, kind: ConfigFileKind): ConfigTarget {
  return { kind, path: file.path, scope: "user", exists: file.exists };
}

function parseError(error: ConfigParseError): ProposalOutcome {
  return { ok: false, code: "parse-error", message: error.message, parseError: error };
}

/** Splits `provider/model` where the model id may itself contain slashes. Known provider ids win. */
export function splitModelKey(key: ModelKey, json?: ModelsJson): { providerId: string; modelId: string } | undefined {
  const providers = isRecord(json?.providers) ? Object.keys(json.providers) : [];
  const known = providers
    .filter((id) => key.startsWith(`${id}/`) && key.length > id.length + 1)
    .sort((a, b) => b.length - a.length)[0];
  if (known) return { providerId: known, modelId: key.slice(known.length + 1) };
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return undefined;
  return { providerId: key.slice(0, slash), modelId: key.slice(slash + 1) };
}

/** Where a model lives in models.json. */
function locateModel(
  json: ModelsJson,
  key: ModelKey,
):
  | { providerId: string; modelId: string; index: number; model: ModelsJsonModel; provider: ModelsJsonProvider }
  | undefined {
  const split = splitModelKey(key, json);
  if (!split || !isRecord(json.providers)) return undefined;
  const provider = json.providers[split.providerId];
  if (!isRecord(provider) || !Array.isArray(provider.models)) return undefined;
  const index = provider.models.findIndex((m) => isRecord(m) && m.id === split.modelId);
  const model = provider.models[index];
  if (index < 0 || !model) return undefined;
  return { ...split, index, model, provider };
}

function makeProposal(
  file: ConfigFileSnapshot,
  fileKind: ConfigFileKind,
  edits: JsonEdit[],
  proposalKind: ConfigProposal["kind"],
  summary: ProposalSummaryItem[],
  followUp: ConfigProposal["followUp"],
  now?: number,
): ProposalOutcome {
  let after: string;
  try {
    after = applyJsonEdits(file.text, edits, fileKind === "models.json" ? "jsonc" : "json");
  } catch (error) {
    return { ok: false, code: "invalid-input", message: error instanceof Error ? error.message : String(error) };
  }
  if (after === file.text) return { ok: false, code: "no-change" };
  return {
    ok: true,
    proposal: buildProposal({
      target: targetOf(file, fileKind),
      kind: proposalKind,
      before: file.text,
      after,
      summary,
      followUp,
      baseHash: file.hash,
      ...(now !== undefined ? { now } : {}),
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Adding detected models
// ---------------------------------------------------------------------------------------------------------

export interface ProposeAddInput {
  /** Current models.json (`exists: false`, `text: ""` when there is none). */
  file: ConfigFileSnapshot;
  kind: ServerKind;
  /** `http://host:port` of the server. */
  origin: string;
  /** The models the user selected. */
  models: DetectedModel[];
  /** Context windows typed by the user, by model id. */
  contextWindows?: Record<string, number>;
  /** Add to this provider, or create it under this id. */
  providerId?: string;
  /** `$NAME`, `!command` or (only if the user insists) a literal, for servers that need a key. */
  apiKeyRef?: string;
  /**
   * The server needs a key (one is stored for it). A new provider then needs `apiKeyRef`: without it the entry
   * would get the placeholder key, which the server refuses. Models added to an existing provider use its key.
   */
  keyRequired?: boolean;
  now?: number;
}

export interface ProposeAddResult {
  proposal?: ConfigProposal;
  /** The provider the models go to. */
  providerId: string;
  /** True when the models are added to an existing provider. */
  existingProvider: boolean;
  /** Models left out because no context window is known: ask the user, then call again. */
  missingContextWindow: string[];
  /** Selected models that the provider already has (left untouched). */
  alreadyConfigured: string[];
  warnings: ModelWarning[];
  error?: { code: ProposalErrorCode; message?: string; parseError?: ConfigParseError };
}

function uniqueProviderId(json: ModelsJson, base: string): string {
  const taken = isRecord(json.providers) ? json.providers : {};
  if (!(base in taken)) return base;
  for (let n = 2; ; n++) if (!(`${base}-${n}` in taken)) return `${base}-${n}`;
}

/**
 * Detected models → a proposal. A provider that already points at the same server (`localhost` and
 * `127.0.0.1` count as the same) gets the missing models appended; its own settings are never changed.
 * Otherwise a new provider `<kind>-<port>` is added (with a numeric suffix if that id is taken).
 */
export function proposeAddModels(input: ProposeAddInput): ProposeAddResult {
  const parsed = parseModelsJson(input.file.text);
  const fallbackId = input.providerId ?? "";
  if (!parsed.ok) {
    return {
      providerId: fallbackId,
      existingProvider: false,
      missingContextWindow: [],
      alreadyConfigured: [],
      warnings: [],
      error: { code: "parse-error", message: parsed.error.message, parseError: parsed.error },
    };
  }
  const json = parsed.json;
  const generateInput: GenerateProviderInput = { kind: input.kind, origin: input.origin, models: input.models };
  if (input.contextWindows) generateInput.contextWindowOverrides = input.contextWindows;
  if (input.apiKeyRef) generateInput.apiKeyRef = input.apiKeyRef;
  const generated = generateProviderEntry(generateInput);
  const base = { missingContextWindow: generated.missingContextWindow, warnings: generated.warnings };

  // Which provider receives the models.
  let existingId: string | undefined;
  if (input.providerId && isRecord(json.providers) && isRecord(json.providers[input.providerId])) {
    const provider = json.providers[input.providerId] as ModelsJsonProvider;
    const same = typeof provider.baseUrl === "string" && endpointKey(provider.baseUrl) === endpointKey(input.origin);
    if (!same) {
      return {
        ...base,
        providerId: input.providerId,
        existingProvider: true,
        alreadyConfigured: [],
        error: { code: "invalid-input", message: `provider ${input.providerId} points at a different server` },
      };
    }
    existingId = input.providerId;
  } else if (!input.providerId) {
    existingId = findProvidersByEndpoint(json, input.origin)[0];
  }

  const models = generated.provider.models ?? [];
  if (existingId !== undefined) {
    const provider = (json.providers as Record<string, ModelsJsonProvider>)[existingId] as ModelsJsonProvider;
    const present = new Set(
      (Array.isArray(provider.models) ? provider.models : []).flatMap((m) =>
        isRecord(m) && typeof m.id === "string" ? [m.id] : [],
      ),
    );
    const fresh = models.filter((m) => !present.has(m.id));
    const alreadyConfigured = models.filter((m) => present.has(m.id)).map((m) => m.id);
    const result: ProposeAddResult = { ...base, providerId: existingId, existingProvider: true, alreadyConfigured };
    if (fresh.length === 0) return result;
    const edits: JsonEdit[] = Array.isArray(provider.models)
      ? fresh.map((model) => ({ path: ["providers", existingId, "models", -1], value: model }))
      : [{ path: ["providers", existingId, "models"], value: fresh }];
    const summary: ProposalSummaryItem[] = fresh.map((m) => ({
      code: "model-added",
      params: { providerId: existingId as string, modelId: m.id, modelKey: modelKey(existingId as string, m.id) },
    }));
    const outcome = makeProposal(
      input.file,
      "models.json",
      edits,
      "add-models",
      summary,
      ["refresh-models"],
      input.now,
    );
    if (outcome.ok) result.proposal = outcome.proposal;
    else result.error = { code: outcome.code, ...(outcome.message ? { message: outcome.message } : {}) };
    return result;
  }

  const providerId = uniqueProviderId(json, input.providerId ?? generated.providerId);
  const result: ProposeAddResult = { ...base, providerId, existingProvider: false, alreadyConfigured: [] };
  if (models.length === 0) return result;
  if (input.keyRequired && !input.apiKeyRef?.trim()) {
    result.error = { code: "invalid-input", message: API_KEY_REF_REQUIRED };
    return result;
  }
  const summary: ProposalSummaryItem[] = [
    { code: "provider-added", params: { providerId } },
    ...models.map(
      (m): ProposalSummaryItem => ({
        code: "model-added",
        params: { providerId, modelId: m.id, modelKey: modelKey(providerId, m.id) },
      }),
    ),
  ];
  const outcome = makeProposal(
    input.file,
    "models.json",
    [{ path: ["providers", providerId], value: generated.provider }],
    "add-provider",
    summary,
    ["refresh-models"],
    input.now,
  );
  if (outcome.ok) result.proposal = outcome.proposal;
  else result.error = { code: outcome.code, ...(outcome.message ? { message: outcome.message } : {}) };
  return result;
}

// ---------------------------------------------------------------------------------------------------------
// Editing configured models
// ---------------------------------------------------------------------------------------------------------

export interface ModelChanges {
  contextWindow?: number;
  maxTokens?: number;
  name?: string;
  reasoning?: boolean;
  vision?: boolean;
}

function positiveInteger(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value > 0);
}

export function proposeModelEdit(input: {
  file: ConfigFileSnapshot;
  modelKey: ModelKey;
  changes: ModelChanges;
  now?: number;
}): ProposalOutcome {
  const parsed = parseModelsJson(input.file.text);
  if (!parsed.ok) return parseError(parsed.error);
  const found = locateModel(parsed.json, input.modelKey);
  if (!found) return { ok: false, code: "not-found" };
  const { changes } = input;
  if (!positiveInteger(changes.contextWindow) || !positiveInteger(changes.maxTokens)) {
    return { ok: false, code: "invalid-input", message: "contextWindow and maxTokens must be positive integers" };
  }
  const at = ["providers", found.providerId, "models", found.index];
  const edits: JsonEdit[] = [];
  if (changes.contextWindow !== undefined) edits.push({ path: [...at, "contextWindow"], value: changes.contextWindow });
  if (changes.maxTokens !== undefined) edits.push({ path: [...at, "maxTokens"], value: changes.maxTokens });
  if (changes.name !== undefined)
    edits.push({ path: [...at, "name"], value: changes.name === "" ? undefined : changes.name });
  if (changes.reasoning !== undefined) edits.push({ path: [...at, "reasoning"], value: changes.reasoning });
  if (changes.vision !== undefined) {
    const others = (Array.isArray(found.model.input) ? found.model.input : ["text"]).filter((m) => m !== "image");
    edits.push({ path: [...at, "input"], value: changes.vision ? [...others, "image"] : others });
  }
  if (edits.length === 0) return { ok: false, code: "no-change" };
  return makeProposal(
    input.file,
    "models.json",
    edits,
    "update-model",
    [
      {
        code: "model-updated",
        params: { providerId: found.providerId, modelId: found.modelId, modelKey: input.modelKey },
      },
    ],
    ["refresh-models"],
    input.now,
  );
}

/** The edit that makes models.json match the context length the server actually runs. */
export function driftChanges(model: Pick<ConfiguredModel, "maxTokens">, actualContextWindow: number): ModelChanges {
  const changes: ModelChanges = { contextWindow: actualContextWindow };
  const cap = defaultMaxTokens(actualContextWindow);
  if (model.maxTokens !== undefined && model.maxTokens > cap) changes.maxTokens = cap;
  return changes;
}

export function proposeModelRemove(input: {
  file: ConfigFileSnapshot;
  modelKey: ModelKey;
  now?: number;
}): ProposalOutcome {
  const parsed = parseModelsJson(input.file.text);
  if (!parsed.ok) return parseError(parsed.error);
  const found = locateModel(parsed.json, input.modelKey);
  if (!found) return { ok: false, code: "not-found" };
  return makeProposal(
    input.file,
    "models.json",
    [{ path: ["providers", found.providerId, "models", found.index], value: undefined }],
    "remove-model",
    [
      {
        code: "model-removed",
        params: { providerId: found.providerId, modelId: found.modelId, modelKey: input.modelKey },
      },
    ],
    ["refresh-models"],
    input.now,
  );
}

/** Writes deep-check suggestions into the model's own `compat` (it is merged over the provider's). */
export function proposeCompatChanges(input: {
  file: ConfigFileSnapshot;
  modelKey: ModelKey;
  suggestions: readonly Pick<CompatSuggestion, "field" | "value">[];
  now?: number;
}): ProposalOutcome {
  const parsed = parseModelsJson(input.file.text);
  if (!parsed.ok) return parseError(parsed.error);
  const found = locateModel(parsed.json, input.modelKey);
  if (!found) return { ok: false, code: "not-found" };
  if (input.suggestions.length === 0) return { ok: false, code: "no-change" };
  const at = ["providers", found.providerId, "models", found.index, "compat"];
  const edits: JsonEdit[] = input.suggestions.map((s) => ({ path: [...at, s.field], value: s.value }));
  return makeProposal(
    input.file,
    "models.json",
    edits,
    "update-model",
    [
      {
        code: "model-updated",
        params: { providerId: found.providerId, modelId: found.modelId, modelKey: input.modelKey },
      },
    ],
    ["refresh-models"],
    input.now,
  );
}

/** `defaultProvider` / `defaultModel` in Pi's settings.json (strict JSON, written under Pi's lock). */
export function proposeDefaultModel(input: {
  settingsFile: ConfigFileSnapshot;
  modelKey: ModelKey;
  modelsJson?: ModelsJson;
  now?: number;
}): ProposalOutcome {
  const parsed = parseConfigText(input.settingsFile.text, "json");
  if (!parsed.ok) return parseError(parsed.error);
  const split = splitModelKey(input.modelKey, input.modelsJson);
  if (!split) return { ok: false, code: "invalid-input", message: "a model key is provider/model" };
  return makeProposal(
    input.settingsFile,
    "settings.json",
    [
      { path: ["defaultProvider"], value: split.providerId },
      { path: ["defaultModel"], value: split.modelId },
    ],
    "set-default-model",
    [{ code: "default-model-set", params: { ...split, modelKey: input.modelKey } }],
    [],
    input.now,
  );
}
