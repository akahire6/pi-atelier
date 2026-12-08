// VS Code adapter for local model management (docs/design/services.md §3, §4). Thin: the logic lives in
// ./detect, ./probe, ./generate, ./health, ./tuning, ./guardEnv and ../config.
//
//   activateModelServices(context, deps) → { disposables, api }
//     commands   piAtelier.detectLocalServers   scan, with the results in the settings view's Models tab (`showDetection`;
//                                               without it: QuickPick of detected servers → models → proposal → consent)
//                piAtelier.checkModelHealth     light check, then (on request) the deep check and its suggestions
//     checks     use the key Pi sends: the models.json `apiKey`, resolved as Pi does (`$NAME` from Pi's environment,
//                `!command` run on the check, ./keyCommand). The key stored for an endpoint serves detection only.
//     api        detect / probe / keys / proposals / consent / health / tuning / guardLaunchEnv — for the settings
//                view and the chat sessions
//
// Settings: piAtelier.local.endpoints (machine), piAtelier.local.autoDetect, piAtelier.guard.enabled,
// piAtelier.guard.capTokens. Endpoint keys live in SecretStorage and are never logged.

import path from "node:path";
import { NS } from "@shared/identity";
import { escapeLiteralForPi } from "@shared/mcp";
import {
  API_KEY_REF_REQUIRED,
  type CompactionTuning,
  type ConfiguredModel,
  endpointKey,
  listConfiguredModels,
  type ModelDeepCheck,
  type ModelHealth,
  type ModelKey,
  type ModelKeyProblem,
  type ModelsJson,
  type ModelsJsonModel,
  type ModelsJsonProvider,
  type OpenAiCompat,
  type TuningScope,
} from "@shared/models";
import type { ApplyResult, ConfigProposal } from "@shared/proposals";
import type { ConfigFileInfo, EndpointVM } from "@shared/protocol/settings";
import * as vscode from "vscode";
import { showErrorMessage, showInformationMessage, showWarningMessage, withProgress } from "../../notifications";
import type { Logger } from "../../ports";
import { type AgentPaths, agentPaths, resolveAgentDir } from "../agentDir";
import { type ConfigFileSnapshot, readConfigFile, type ValidationOutcome } from "../config/apply";
import { ProposalConsent } from "../config/consent";
import { parseConfigText } from "../config/jsoncEdit";
import { type PiCliCommand, piListModels } from "../piCli";
import { candidateEndpoints, detectEndpoints, normalizeEndpoint, sortEndpoints } from "./detect";
import {
  driftChanges,
  type ModelChanges,
  type ProposalOutcome,
  type ProposeAddResult,
  parseModelsJson,
  proposeAddModels,
  proposeCompatChanges,
  proposeDefaultModel,
  proposeModelEdit,
  proposeModelRemove,
  splitModelKey,
} from "./generate";
import { guardLaunchEnv, readGuardSettings } from "./guardEnv";
import { type DeepCheckTarget, deepCheck, type HealthTarget, lightCheck, resolveApiKey } from "./health";
import { runKeyCommand } from "./keyCommand";
import { proposeCompactionOverride, tuningCandidates } from "./tuning";

export const MODEL_COMMANDS = {
  detectLocalServers: `${NS}.detectLocalServers`,
  checkModelHealth: `${NS}.checkModelHealth`,
} as const;

const SECRET_PREFIX = `${NS}.endpointKey:`;
const AUTO_DETECT_DELAY_MS = 4_000;

export interface ModelServicesDeps {
  logger: Logger;
  /** How to run Pi (for `pi --list-models` after a write); undefined while Pi is not found. */
  getPiCommand(): Promise<PiCliCommand | undefined>;
  /**
   * The environment Pi sessions get (process + login shell + `piAtelier.pi.env`): it decides the agent dir
   * and resolves `$NAME` keys. Default: `process.env` with `piAtelier.pi.env` on top.
   */
  getPiEnvironment?(): Promise<NodeJS.ProcessEnv>;
  /**
   * Variables the extension adds to a Pi launch that a `$NAME` key may refer to (MCP variables from SecretStorage).
   * Pi's own environment wins over them, as at launch.
   */
  getLaunchVariables?(): Promise<Record<string, string>>;
  /** The model of the focused chat, offered first by "Check Model Health". */
  getActiveModel?(): ModelKey | undefined;
  /**
   * A models.json / settings.json proposal was written and validated, or written, rejected by validation and
   * restored. Sessions act on `proposal.followUp` (refresh-models / reload / restart). Not called for mcp.json:
   * the MCP service reports those after `pi mcp list` (`McpServicesApi.onDidWrite`).
   */
  onConfigApplied?(proposal: ConfigProposal): void;
  /**
   * Runs a scan where its results are shown (the Models tab of the settings view). `piAtelier.detectLocalServers`
   * uses it when given; the QuickPick flow then only follows the first-run notification's "Add…".
   */
  showDetection?(): Promise<unknown>;
}

export interface ProposeAddRequest {
  origin: string;
  modelIds: string[];
  contextWindows?: Record<string, number>;
  providerId?: string;
  apiKeyRef?: string;
}

export interface ModelServicesApi {
  paths(): Promise<AgentPaths>;
  /** Probes the candidates. `automatic` scans are limited to loopback. */
  detect(options?: { automatic?: boolean }): Promise<EndpointVM[]>;
  /** Results of the last detection (empty before the first). */
  endpoints(): EndpointVM[];
  /** Probes one endpoint typed by the user (does not save it to the settings). */
  probe(url: string): Promise<EndpointVM | undefined>;
  setEndpointKey(origin: string, key: string): Promise<EndpointVM | undefined>;
  clearEndpointKey(origin: string): Promise<EndpointVM | undefined>;
  /** models.json state and its flattened models. */
  configured(): Promise<{ file: ConfigFileInfo; models: ConfiguredModel[] }>;
  proposeAdd(request: ProposeAddRequest): Promise<ProposeAddResult>;
  proposeEdit(modelKey: ModelKey, changes: ModelChanges): Promise<ProposalOutcome>;
  proposeRemove(modelKey: ModelKey): Promise<ProposalOutcome>;
  proposeDefault(modelKey: ModelKey): Promise<ProposalOutcome>;
  /** Suggestions from the last deep check of this model, limited to `fields`. */
  proposeCompat(modelKey: ModelKey, fields: string[]): Promise<ProposalOutcome>;
  /** `pi-settings` → settings.json proposal; `session-only` → nothing is written (undefined). */
  proposeTuning(modelKey: ModelKey, scope: TuningScope): Promise<ProposalOutcome | undefined>;
  tuning(): Promise<CompactionTuning[]>;
  checkHealth(modelKey: ModelKey): Promise<ModelHealth>;
  deepCheck(modelKey: ModelKey): Promise<ModelDeepCheck>;
  /** Native diff + modal Save/Cancel; writes, validates and logs only after Save. */
  review(proposal: ConfigProposal): Promise<ApplyResult>;
  /** Writes a proposal the user already accepted in the settings view. */
  applyConsented(proposal: ConfigProposal): Promise<ApplyResult>;
  openDiff(proposal: ConfigProposal): Promise<void>;
  /** `{ PIA_GUARD_CONFIG }` for SessionDeps.getLaunchEnv. */
  /**
   * The output guard's launch variables. `outputDir` replaces the folder where full outputs are saved (an incognito
   * chat's private temporary folder).
   */
  guardLaunchEnv(outputDir?: string): Record<string, string>;
}

function section(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(NS);
}

function readEndpointsSetting(): string[] {
  const value = section().get<unknown>("local.endpoints");
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function activateModelServices(
  context: vscode.ExtensionContext,
  deps: ModelServicesDeps,
): { disposables: vscode.Disposable[]; api: ModelServicesApi } {
  const log = deps.logger;
  const consent = new ProposalConsent({
    logger: log,
    backupDir: path.join(context.globalStorageUri.fsPath, "config-backups"),
  });
  const guardOutputDir = path.join(context.globalStorageUri.fsPath, "tool-output");
  const keys = new Map<string, string>();
  let lastEndpoints: EndpointVM[] = [];
  const deepChecks = new Map<ModelKey, ModelDeepCheck>();

  const piEnv = async (): Promise<NodeJS.ProcessEnv> => {
    if (deps.getPiEnvironment) return deps.getPiEnvironment();
    const extra = section().get<unknown>("pi.env");
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (isRecord(extra)) for (const [k, v] of Object.entries(extra)) if (typeof v === "string") env[k] = v;
    return env;
  };
  const paths = async () => agentPaths(resolveAgentDir({ env: await piEnv() }));

  const secretKey = (origin: string) => `${SECRET_PREFIX}${endpointKey(origin) ?? origin}`;
  const loadKeys = async (origins: readonly string[]) => {
    await Promise.all(
      origins.map(async (origin) => {
        const value = await context.secrets.get(secretKey(origin));
        if (value) keys.set(endpointKey(origin) ?? origin, value);
        else keys.delete(endpointKey(origin) ?? origin);
      }),
    );
  };
  const keyFor = (origin: string) => keys.get(endpointKey(origin) ?? origin);

  const readModels = async (): Promise<{ file: ConfigFileSnapshot; json?: ModelsJson; error?: string }> => {
    const file = await readConfigFile((await paths()).modelsJson);
    const parsed = parseModelsJson(file.text);
    return parsed.ok ? { file, json: parsed.json } : { file, error: parsed.error.message };
  };
  const readSettings = async (): Promise<{ file: ConfigFileSnapshot; value: Record<string, unknown> }> => {
    const file = await readConfigFile((await paths()).settingsJson);
    const parsed = parseConfigText(file.text, "json");
    return { file, value: parsed.ok ? parsed.value : {} };
  };

  const replaceEndpoint = (vm: EndpointVM) => {
    const key = endpointKey(vm.origin);
    const index = lastEndpoints.findIndex((e) => endpointKey(e.origin) === key);
    if (index >= 0) lastEndpoints[index] = vm;
    else lastEndpoints.push(vm);
    lastEndpoints = sortEndpoints(lastEndpoints);
  };

  const probeOne = async (origin: string, source: EndpointVM["source"]): Promise<EndpointVM | undefined> => {
    await loadKeys([origin]);
    const { json } = await readModels();
    const [vm] = await detectEndpoints([{ origin, source }], {
      apiKeyFor: keyFor,
      hasKey: (o) => keyFor(o) !== undefined,
      ...(json ? { modelsJson: json } : {}),
    });
    if (vm) replaceEndpoint(vm);
    return vm;
  };

  const detect = async (options: { automatic?: boolean } = {}): Promise<EndpointVM[]> => {
    const { json } = await readModels();
    const env = await piEnv();
    const targets = candidateEndpoints({
      userEndpoints: readEndpointsSetting(),
      ...(json ? { modelsJson: json } : {}),
      env,
      loopbackOnly: options.automatic === true,
    });
    await loadKeys(targets.map((t) => t.origin));
    const endpoints = await detectEndpoints(targets, {
      apiKeyFor: keyFor,
      hasKey: (origin) => keyFor(origin) !== undefined,
      ...(json ? { modelsJson: json } : {}),
    });
    lastEndpoints = sortEndpoints(endpoints);
    for (const vm of lastEndpoints) {
      if (vm.status === "ok") log.info(`[models] ${vm.kind} at ${vm.origin}: ${vm.models.length} model(s)`);
      else if (vm.status === "needs-key") log.info(`[models] ${vm.origin} needs an API key`);
      else log.debug(`[models] ${vm.origin}: ${vm.status}`);
    }
    return lastEndpoints;
  };

  /** `pi --list-models` with the agent dir of the written file: Pi must load it without errors. */
  const validateModels =
    (expected: string[]) =>
    async (written: string): Promise<ValidationOutcome> => {
      const cli = await deps.getPiCommand();
      if (!cli) {
        log.warn("[models] Pi was not found: the written models.json could not be checked with `pi --list-models`");
        return { ok: true };
      }
      const env = {
        ...(await piEnv()),
        PI_CODING_AGENT_DIR: path.dirname(written),
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      };
      const listed = await piListModels(cli, { env, timeoutMs: 45_000 });
      if (listed.loadError) return { ok: false, message: listed.loadError };
      if (listed.result.timedOut || listed.result.error) {
        log.warn(`[models] could not run \`pi --list-models\`: ${listed.result.error ?? "timed out"}`);
        return { ok: true };
      }
      const seen = new Set(listed.models.map((m) => `${m.provider}/${m.model}`));
      const missing = expected.filter((key) => !seen.has(key));
      if (missing.length > 0) {
        // A `$NAME` key that is not set hides a provider; that is not a broken file.
        log.warn(`[models] \`pi --list-models\` does not list ${missing.join(", ")} (is its API key available to Pi?)`);
      }
      return { ok: true };
    };

  const applyOptions = (proposal: ConfigProposal) => {
    if (proposal.target.kind !== "models.json") return {};
    const expected = proposal.summary.flatMap((item) =>
      item.code === "model-added" && typeof item.params?.modelKey === "string" ? [item.params.modelKey] : [],
    );
    return { validate: validateModels(expected) };
  };
  const afterApply = (proposal: ConfigProposal, result: ApplyResult) => {
    // mcp.json is verified with `pi mcp list` after this returns: the MCP service reports it (`onDidWrite`) once
    // Pi accepted the file or the write was rolled back, so sessions never reload a rejected file.
    if (proposal.target.kind === "mcp.json" || proposal.target.kind === "project-mcp.json") return result;
    // `validation-failed` means the file was written, rejected and restored: sessions that started meanwhile
    // read the rejected file, so they get the follow-up too.
    if (result.ok || result.reason === "validation-failed") deps.onConfigApplied?.(proposal);
    return result;
  };

  /** The environment a Pi session resolves `$NAME` keys in. */
  const sessionEnv = async (): Promise<NodeJS.ProcessEnv> => ({
    ...((await deps.getLaunchVariables?.()) ?? {}),
    ...(await piEnv()),
  });

  const healthTarget = async (
    key: ModelKey,
  ): Promise<{ target: DeepCheckTarget; model: ConfiguredModel; keyProblem?: ModelKeyProblem } | undefined> => {
    const { json } = await readModels();
    if (!json) return undefined;
    const model = listConfiguredModels(json).find((m) => m.key === key);
    const split = splitModelKey(key, json);
    if (!model?.baseUrl || !split) return undefined;
    const provider = (json.providers?.[split.providerId] ?? {}) as ModelsJsonProvider;
    const raw = (provider.models ?? []).find((m) => isRecord(m) && m.id === split.modelId) as
      | ModelsJsonModel
      | undefined;
    // The key Pi sends, never the one stored for detection: a check must fail where the chat would.
    const env = await sessionEnv();
    const resolved = await resolveApiKey(
      typeof provider.apiKey === "string" ? provider.apiKey : undefined,
      env,
      async (command) => {
        const result = await runKeyCommand(command, { env });
        if (result.ok) return result.value;
        log.warn(
          `[models] the apiKey command of provider ${split.providerId} failed: ${result.failure}${result.code !== undefined ? ` (exit code ${result.code})` : ""}`,
        );
        return undefined;
      },
    );
    const apiKey = resolved.ok ? resolved.key : undefined;
    const compat: OpenAiCompat = { ...(provider.compat ?? {}), ...(raw?.compat ?? {}) };
    const target: DeepCheckTarget = {
      baseUrl: model.baseUrl,
      modelId: model.modelId,
      reasoning: model.reasoning,
      compat,
    };
    if (apiKey) target.apiKey = apiKey;
    if (model.contextWindow !== undefined) target.configuredContextWindow = model.contextWindow;
    if (raw?.thinkingLevelMap) target.thinkingLevelMap = raw.thinkingLevelMap;
    return resolved.ok ? { target, model } : { target, model, keyProblem: resolved.problem };
  };

  const api: ModelServicesApi = {
    paths,
    detect,
    endpoints: () => [...lastEndpoints],
    probe: async (url) => {
      const origin = normalizeEndpoint(url);
      return origin ? probeOne(origin, "user") : undefined;
    },
    setEndpointKey: async (origin, key) => {
      await context.secrets.store(secretKey(origin), key);
      log.info(`[models] stored an API key for ${origin}`);
      return probeOne(origin, lastEndpoints.find((e) => e.origin === origin)?.source ?? "user");
    },
    clearEndpointKey: async (origin) => {
      await context.secrets.delete(secretKey(origin));
      keys.delete(endpointKey(origin) ?? origin);
      log.info(`[models] removed the API key for ${origin}`);
      return probeOne(origin, lastEndpoints.find((e) => e.origin === origin)?.source ?? "user");
    },
    configured: async () => {
      const { file, json, error } = await readModels();
      const info: ConfigFileInfo = { kind: "models.json", path: file.path, exists: file.exists };
      if (error) info.parseError = error;
      return { file: info, models: json ? listConfiguredModels(json) : [] };
    },
    proposeAdd: async (request) => {
      const origin = normalizeEndpoint(request.origin) ?? request.origin;
      const endpoint = lastEndpoints.find((e) => endpointKey(e.origin) === endpointKey(origin));
      const fresh = endpoint?.status === "ok" ? endpoint : await probeOne(origin, endpoint?.source ?? "user");
      const { file } = await readModels();
      if (fresh?.status !== "ok" || !fresh.kind) {
        return {
          providerId: request.providerId ?? "",
          existingProvider: false,
          missingContextWindow: [],
          alreadyConfigured: [],
          warnings: [],
          error: { code: "not-found", message: `no model server at ${origin}` },
        };
      }
      const models = fresh.models.filter((m) => request.modelIds.includes(m.id));
      return proposeAddModels({
        file,
        kind: fresh.kind,
        origin: fresh.origin,
        models,
        ...(request.contextWindows ? { contextWindows: request.contextWindows } : {}),
        ...(request.providerId ? { providerId: request.providerId } : {}),
        ...(request.apiKeyRef ? { apiKeyRef: request.apiKeyRef } : {}),
        keyRequired: fresh.hasKey,
      });
    },
    proposeEdit: async (key, changes) => proposeModelEdit({ file: (await readModels()).file, modelKey: key, changes }),
    proposeRemove: async (key) => proposeModelRemove({ file: (await readModels()).file, modelKey: key }),
    proposeDefault: async (key) => {
      const { json } = await readModels();
      return proposeDefaultModel({
        settingsFile: (await readSettings()).file,
        modelKey: key,
        ...(json ? { modelsJson: json } : {}),
      });
    },
    proposeCompat: async (key, fields) => {
      const check = deepChecks.get(key);
      const suggestions = (check?.suggestions ?? []).filter((s) => fields.includes(s.field));
      return proposeCompatChanges({ file: (await readModels()).file, modelKey: key, suggestions });
    },
    proposeTuning: async (key, scope) => {
      if (scope === "session-only") return undefined;
      const { json } = await readModels();
      const model = json ? listConfiguredModels(json).find((m) => m.key === key) : undefined;
      if (!model?.contextWindow) return { ok: false, code: "not-found" };
      return proposeCompactionOverride({
        settingsFile: (await readSettings()).file,
        modelKey: key,
        contextWindow: model.contextWindow,
      });
    },
    tuning: async () => {
      const { json } = await readModels();
      return json ? tuningCandidates(listConfiguredModels(json), (await readSettings()).value) : [];
    },
    checkHealth: async (key) => {
      const found = await healthTarget(key);
      if (!found) return { state: "unknown" };
      if (found.keyProblem) {
        log.info(`[models] health of ${key}: Pi cannot get its API key (${keyProblemLog(found.keyProblem)})`);
        return { state: "auth-failed", checkedAt: Date.now(), key: found.keyProblem };
      }
      const health = await lightCheck(found.target as HealthTarget);
      log.info(`[models] health of ${key}: ${health.state}`);
      return health;
    },
    deepCheck: async (key) => {
      const found = await healthTarget(key);
      if (!found) return { checkedAt: Date.now(), ok: false, error: "model not found in models.json", suggestions: [] };
      if (found.keyProblem) {
        log.info(
          `[models] deep check of ${key} skipped: Pi cannot get its API key (${keyProblemLog(found.keyProblem)})`,
        );
        const result: ModelDeepCheck = {
          checkedAt: Date.now(),
          ok: false,
          error: keyProblemText(found.keyProblem),
          suggestions: [],
        };
        deepChecks.set(key, result);
        return result;
      }
      log.info(`[models] deep check of ${key} (two short requests to the model)`);
      const result = await deepCheck(found.target);
      if (!result.ok && result.error !== undefined && /^HTTP 40[13]:/.test(result.error)) {
        result.error = `${refusedKeyText()} ${result.error}`;
      }
      deepChecks.set(key, result);
      log.info(
        `[models] deep check of ${key}: ${result.ok ? "ok" : "problems"}; suggestions: ${result.suggestions.map((s) => s.field).join(", ") || "none"}`,
      );
      return result;
    },
    review: async (proposal) => afterApply(proposal, await consent.review(proposal, applyOptions(proposal))),
    applyConsented: async (proposal) =>
      afterApply(proposal, await consent.applyConsented(proposal, applyOptions(proposal))),
    openDiff: (proposal) => consent.openDiff(proposal),
    guardLaunchEnv: (outputDir) =>
      guardLaunchEnv(
        readGuardSettings((key) => section().get<unknown>(key)),
        outputDir ?? guardOutputDir,
      ),
  };

  const disposables: vscode.Disposable[] = [
    consent,
    vscode.commands.registerCommand(MODEL_COMMANDS.detectLocalServers, () =>
      deps.showDetection ? deps.showDetection() : runDetectCommand(api, log),
    ),
    vscode.commands.registerCommand(MODEL_COMMANDS.checkModelHealth, (key?: unknown) =>
      runHealthCommand(api, typeof key === "string" ? key : deps.getActiveModel?.(), log),
    ),
  ];

  if (section().get<boolean>("local.autoDetect") !== false) {
    const timer = setTimeout(() => void autoDetect(api, log), AUTO_DETECT_DELAY_MS);
    disposables.push(new vscode.Disposable(() => clearTimeout(timer)));
  }
  return { disposables, api };
}

// ---------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------

function describeKind(kind: string | undefined): string {
  switch (kind) {
    case "llamacpp":
      return "llama.cpp";
    case "ollama":
      return "Ollama";
    case "lmstudio":
      return "LM Studio";
    case "vllm":
      return "vLLM";
    default:
      return vscode.l10n.t("OpenAI-compatible server");
  }
}

/** A 401 / 403 to the key Pi sends. Same text as the settings view's (src/webview/settings/labels.ts). */
function refusedKeyText(): string {
  return vscode.l10n.t("The server refused the API key that Pi sends (apiKey in models.json).");
}

/** Why Pi cannot get its key. Same texts as the settings view's (src/webview/settings/labels.ts). */
function keyProblemText(problem: ModelKeyProblem): string {
  return problem.kind === "env-unset"
    ? vscode.l10n.t(
        "Pi cannot get the API key: {0} is not set in Pi's environment.",
        problem.names.map((name) => `$${name}`).join(", "),
      )
    : vscode.l10n.t("Pi cannot get the API key: the apiKey command in models.json failed.");
}

/** For the log: names only, never a value or the command. */
function keyProblemLog(problem: ModelKeyProblem): string {
  return problem.kind === "env-unset" ? `not set: ${problem.names.join(", ")}` : "the apiKey command failed";
}

function errorText(error: { code: string; message?: string } | undefined): string {
  if (!error) return "";
  switch (error.code) {
    case "parse-error":
      return vscode.l10n.t("models.json could not be read: {0}", error.message ?? "");
    case "not-found":
      return vscode.l10n.t("The model or server was not found.");
    case "no-change":
      return vscode.l10n.t("Nothing needs to change.");
    default:
      return error.message === API_KEY_REF_REQUIRED
        ? vscode.l10n.t("Enter how Pi gets the API key ($NAME or !command).")
        : (error.message ?? error.code);
  }
}

/** First run: when no model is configured, look on loopback and offer what was found. */
async function autoDetect(api: ModelServicesApi, log: Logger): Promise<void> {
  try {
    const { models, file } = await api.configured();
    if (models.length > 0 || file.parseError) return;
    const found = (await api.detect({ automatic: true })).filter((e) => e.status === "ok" && e.models.length > 0);
    const first = found[0];
    if (!first) return;
    const add = vscode.l10n.t("Add…");
    const never = vscode.l10n.t("Don't Look Again");
    const choice = await showInformationMessage(
      vscode.l10n.t(
        "Found {0} at {1} with {2} model(s). Add it to Pi?",
        describeKind(first.kind),
        first.origin,
        first.models.length,
      ),
      add,
      never,
    );
    if (choice === add) await runDetectCommand(api, log);
    else if (choice === never) await section().update("local.autoDetect", false, vscode.ConfigurationTarget.Global);
  } catch (error) {
    log.warn(`[models] automatic detection failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface EndpointItem extends vscode.QuickPickItem {
  endpoint?: EndpointVM;
  action?: "add-endpoint";
}

async function runDetectCommand(api: ModelServicesApi, log: Logger): Promise<void> {
  const endpoints = await withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Looking for local model servers…") },
    () => api.detect(),
  );
  const items: EndpointItem[] = [];
  for (const endpoint of endpoints) {
    if (endpoint.status === "ok") {
      items.push({
        label: `$(server) ${describeKind(endpoint.kind)}  ${endpoint.origin}`,
        description: endpoint.models.map((m) => m.id).join(", "),
        detail:
          endpoint.existingProviderIds.length > 0
            ? vscode.l10n.t("Already in models.json as {0}", endpoint.existingProviderIds.join(", "))
            : undefined,
        endpoint,
      });
    } else if (endpoint.status === "needs-key") {
      items.push({ label: `$(key) ${endpoint.origin}`, description: vscode.l10n.t("Needs an API key"), endpoint });
    }
  }
  items.push({ label: `$(add) ${vscode.l10n.t("Add an endpoint…")}`, action: "add-endpoint" });
  const placeHolder =
    items.length > 1
      ? vscode.l10n.t("Choose a server to add to Pi's models.json")
      : vscode.l10n.t("No model server answered. Add an endpoint (for example an SSH tunnel port)?");
  const picked = await vscode.window.showQuickPick(items, { placeHolder, ignoreFocusOut: true });
  if (!picked) return;

  let endpoint = picked.endpoint;
  if (picked.action === "add-endpoint") {
    const url = await vscode.window.showInputBox({
      prompt: vscode.l10n.t("URL of an OpenAI-compatible server, for example http://127.0.0.1:8002"),
      ignoreFocusOut: true,
      validateInput: (value) =>
        normalizeEndpoint(value) ? undefined : vscode.l10n.t("Enter an http(s) URL or host:port"),
    });
    if (!url) return;
    const origin = normalizeEndpoint(url) as string;
    const saved = readEndpointsSetting();
    if (!saved.some((e) => endpointKey(normalizeEndpoint(e) ?? e) === endpointKey(origin))) {
      await section().update("local.endpoints", [...saved, origin], vscode.ConfigurationTarget.Global);
    }
    endpoint = await api.probe(origin);
  }
  if (endpoint?.status === "needs-key") {
    const key = await vscode.window.showInputBox({
      prompt: vscode.l10n.t("API key for {0} (stored in VS Code's secret storage)", endpoint.origin),
      password: true,
      ignoreFocusOut: true,
    });
    if (!key) return;
    endpoint = await api.setEndpointKey(endpoint.origin, key);
  }
  if (endpoint?.status !== "ok") {
    void showWarningMessage(
      vscode.l10n.t("No OpenAI-compatible model server answered at {0}.", endpoint?.origin ?? ""),
    );
    return;
  }
  await addFromEndpoint(api, endpoint, log);
}

async function addFromEndpoint(api: ModelServicesApi, endpoint: EndpointVM, log: Logger): Promise<void> {
  let modelIds = endpoint.models.map((m) => m.id);
  if (endpoint.models.length > 1) {
    const picked = await vscode.window.showQuickPick(
      endpoint.models.map((m) => ({
        label: m.id,
        description: m.contextWindow
          ? vscode.l10n.t("context {0}", m.contextWindow)
          : vscode.l10n.t("context length unknown"),
        detail: m.loaded === false ? vscode.l10n.t("Not loaded") : undefined,
        picked: m.loaded !== false,
      })),
      { canPickMany: true, placeHolder: vscode.l10n.t("Models to add"), ignoreFocusOut: true },
    );
    if (!picked || picked.length === 0) return;
    modelIds = picked.map((p) => p.label);
  }

  // Context windows the server does not report: ask, never use the trained maximum silently.
  const contextWindows: Record<string, number> = {};
  for (const model of endpoint.models.filter((m) => modelIds.includes(m.id) && m.contextWindow === undefined)) {
    const answer = await vscode.window.showInputBox({
      prompt: vscode.l10n.t("Context length for {0} (the server does not report the value in use)", model.id),
      placeHolder: model.trainingContextWindow
        ? vscode.l10n.t("Trained maximum: {0}", model.trainingContextWindow)
        : "32768",
      ignoreFocusOut: true,
      validateInput: (value) =>
        /^\d+$/.test(value.trim()) && Number(value) > 0 ? undefined : vscode.l10n.t("Enter a positive whole number"),
    });
    if (!answer) return;
    contextWindows[model.id] = Number(answer.trim());
  }

  // Models added to a provider that already points at this server keep that provider's key.
  let apiKeyRef: string | undefined;
  if (endpoint.hasKey && endpoint.existingProviderIds.length === 0) {
    apiKeyRef = await askKeyReference(endpoint.origin);
    if (apiKeyRef === undefined) return;
  }

  const result = await api.proposeAdd({
    origin: endpoint.origin,
    modelIds,
    contextWindows,
    ...(apiKeyRef ? { apiKeyRef } : {}),
  });
  if (!result.proposal) {
    const message =
      result.error !== undefined
        ? errorText(result.error)
        : result.alreadyConfigured.length > 0
          ? vscode.l10n.t("Already configured: {0}", result.alreadyConfigured.join(", "))
          : vscode.l10n.t("Nothing to add.");
    void showInformationMessage(message);
    return;
  }
  const applied = await api.review(result.proposal);
  if (!applied.ok) {
    if (applied.reason === "stale") {
      void showWarningMessage(vscode.l10n.t("models.json changed while the diff was open. Run the command again."));
    } else if (applied.reason !== "declined") {
      void showErrorMessage(vscode.l10n.t("models.json was not changed: {0}", applied.message ?? applied.reason));
    }
    return;
  }
  void showInformationMessage(
    vscode.l10n.t("Added to models.json as provider {0}. Chats pick it up after a model refresh.", result.providerId),
  );
  log.info(`[models] added ${modelIds.length} model(s) from ${endpoint.origin} as ${result.providerId}`);

  // Small context windows: offer the compaction override right away.
  for (const tuning of await api.tuning()) {
    if (!modelIds.some((id) => tuning.modelKey === `${result.providerId}/${id}`)) continue;
    const yes = vscode.l10n.t("Review Change");
    const choice = await showInformationMessage(
      vscode.l10n.t(
        "{0} has a {1}-token context. Pi's default compaction settings would compact again and again. Use reserve {2} / keep recent {3} for this model?",
        tuning.modelKey,
        tuning.contextWindow,
        tuning.proposed.reserveTokens,
        tuning.proposed.keepRecentTokens,
      ),
      yes,
    );
    if (choice !== yes) continue;
    const outcome = await api.proposeTuning(tuning.modelKey, "pi-settings");
    if (outcome?.ok) await api.review(outcome.proposal);
  }
}

/** How Pi should get the key: an environment variable, a command, or (if the user insists) the key itself. */
async function askKeyReference(origin: string): Promise<string | undefined> {
  const env = vscode.l10n.t("Environment variable (recommended)");
  const command = vscode.l10n.t("Command that prints the key");
  const literal = vscode.l10n.t("Write the key into models.json");
  const choice = await vscode.window.showQuickPick(
    [
      { label: env, description: "$NAME" },
      { label: command, description: "!command" },
      { label: literal, description: vscode.l10n.t("Anyone who can read the file can read the key") },
    ],
    { placeHolder: vscode.l10n.t("How should Pi get the API key for {0}?", origin), ignoreFocusOut: true },
  );
  if (!choice) return undefined;
  if (choice.label === env) {
    const name = await vscode.window.showInputBox({
      prompt: vscode.l10n.t("Name of the environment variable that holds the key"),
      value: "LOCAL_LLM_API_KEY",
      ignoreFocusOut: true,
      validateInput: (value) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : vscode.l10n.t("Letters, digits and _ only"),
    });
    return name ? `$${name}` : undefined;
  }
  if (choice.label === command) {
    const cmd = await vscode.window.showInputBox({
      prompt: vscode.l10n.t("Command whose output is the key"),
      ignoreFocusOut: true,
    });
    return cmd ? `!${cmd.replace(/^!/, "")}` : undefined;
  }
  // The literal key is only available from SecretStorage through the probe; ask again rather than read it back.
  const key = await vscode.window.showInputBox({
    prompt: vscode.l10n.t("API key to write into models.json"),
    password: true,
    ignoreFocusOut: true,
  });
  // Pi reads `$NAME` and a leading `!` in apiKey as a variable and a command: escape them so it gets the key itself.
  return key ? escapeLiteralForPi(key) : undefined;
}

async function runHealthCommand(api: ModelServicesApi, preferred: ModelKey | undefined, log: Logger): Promise<void> {
  const { models } = await api.configured();
  if (models.length === 0) {
    void showInformationMessage(vscode.l10n.t("No models are configured in models.json."));
    return;
  }
  let key = preferred && models.some((m) => m.key === preferred) ? preferred : undefined;
  if (!key) {
    const picked = await vscode.window.showQuickPick(
      models.map((m) => ({ label: m.key, description: m.baseUrl })),
      { placeHolder: vscode.l10n.t("Model to check") },
    );
    if (!picked) return;
    key = picked.label;
  }
  const modelKey = key;
  const health = await api.checkHealth(modelKey);
  const deep = vscode.l10n.t("Run Deep Check");
  switch (health.state) {
    case "ok": {
      const choice = await showInformationMessage(
        vscode.l10n.t("{0} is reachable ({1} ms).", modelKey, health.latencyMs ?? "?"),
        deep,
      );
      if (choice === deep) await runDeepCheck(api, modelKey, log);
      return;
    }
    case "ctx-drift": {
      const update = vscode.l10n.t("Update models.json");
      const choice = await showWarningMessage(
        vscode.l10n.t(
          "{0}: the server runs a {1}-token context but models.json declares {2}.",
          modelKey,
          health.actual,
          health.configured,
        ),
        update,
      );
      if (choice !== update) return;
      const model = models.find((m) => m.key === modelKey);
      const outcome = await api.proposeEdit(modelKey, driftChanges(model ?? {}, health.actual));
      if (outcome.ok) await api.review(outcome.proposal);
      else void showWarningMessage(errorText(outcome));
      return;
    }
    case "loading":
      void showInformationMessage(vscode.l10n.t("{0}: the server is still loading the model.", modelKey));
      return;
    case "auth-failed":
      void showWarningMessage(`${modelKey}: ${health.key ? keyProblemText(health.key) : refusedKeyText()}`);
      return;
    case "unreachable":
      void showWarningMessage(
        vscode.l10n.t("{0}: no answer from the server. If it runs through an SSH tunnel, check the tunnel.", modelKey),
      );
      return;
    default:
      void showWarningMessage(vscode.l10n.t("{0} was not found in models.json.", modelKey));
  }
}

async function runDeepCheck(api: ModelServicesApi, modelKey: ModelKey, _log: Logger): Promise<void> {
  const result = await withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: vscode.l10n.t("Sending two short requests to {0}…", modelKey),
    },
    () => api.deepCheck(modelKey),
  );
  const facts = [
    result.ttftMs !== undefined ? vscode.l10n.t("first token {0} ms", result.ttftMs) : undefined,
    result.tokensPerSecond !== undefined ? vscode.l10n.t("{0} tokens/s", result.tokensPerSecond) : undefined,
    result.toolCallOk === undefined
      ? undefined
      : result.toolCallOk
        ? vscode.l10n.t("tool calls work")
        : vscode.l10n.t("tool call failed"),
    result.reasoningSeparated === false ? vscode.l10n.t("thinking arrives inside the answer text") : undefined,
  ].filter((f): f is string => f !== undefined);
  const summary = facts.join(", ");
  if (result.suggestions.length === 0) {
    const text = result.ok
      ? vscode.l10n.t("{0}: deep check passed ({1}).", modelKey, summary)
      : vscode.l10n.t("{0}: deep check found problems: {1}", modelKey, result.error ?? summary);
    void (result.ok ? showInformationMessage(text) : showWarningMessage(text));
    return;
  }
  const review = vscode.l10n.t("Review Suggested Changes");
  const choice = await showWarningMessage(
    vscode.l10n.t(
      "{0}: the server needs different compatibility settings ({1}).",
      modelKey,
      result.suggestions.map((s) => `${s.field}: ${String(s.value)}`).join(", "),
    ),
    review,
  );
  if (choice !== review) return;
  const outcome = await api.proposeCompat(
    modelKey,
    result.suggestions.map((s) => s.field),
  );
  if (outcome.ok) await api.review(outcome.proposal);
  else void showWarningMessage(errorText(outcome));
}
