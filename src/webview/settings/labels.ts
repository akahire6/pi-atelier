// Localized text for the codes the settings view renders. One literal `l10n.t` per case so the extractor sees every
// string (design §13). Raw data (paths, model ids, provider messages) is never passed through here.

import type {
  McpConnectionState,
  McpErrorCode,
  McpExposure,
  McpImportSkipReason,
  McpImportWarningCode,
} from "@shared/mcp";
import {
  API_KEY_REF_REQUIRED,
  type CompatSuggestion,
  type ModelHealth,
  type ModelKeyProblem,
  type ModelWarningCode,
  type ServerKind,
} from "@shared/models";
import type { ApplyResult, ProposalSummaryItem } from "@shared/proposals";
import type { PermissionMode } from "@shared/protocol/common";
import type { EndpointVM, PermissionRuleScope, SettingsError } from "@shared/protocol/settings";
import type { LocalFetchPolicy } from "@shared/web";
import * as l10n from "@vscode/l10n";

export function settingsErrorText(code: SettingsError["code"] | "disposed", detail: string): string {
  switch (code) {
    case "pi-not-found":
      return l10n.t("Pi was not found. Set its path in the Advanced tab.");
    case "untrusted-workspace":
      return l10n.t("Not available in Restricted Mode. Trust the workspace first.");
    case "file-parse-error":
      return l10n.t("The file is not valid JSON, so it cannot be edited safely. Fix it first.");
    case "not-found":
      return l10n.t("That item no longer exists.");
    case "invalid-input":
      if (detail === "no-change") return l10n.t("Nothing to change.");
      if (detail === API_KEY_REF_REQUIRED) return l10n.t("Enter how Pi gets the API key ($NAME or !command).");
      return l10n.t("The value is not valid.");
    case "read-only":
      return l10n.t("This cannot be changed here.");
    case "busy":
      return l10n.t("Another change is being saved. Try again in a moment.");
    case "timeout":
      return l10n.t("The extension did not answer in time.");
    case "cancelled":
      return l10n.t("Not changed: you cancelled the confirmation.");
    case "disposed":
      return l10n.t("The view was closed.");
    case "internal":
      return l10n.t("Something went wrong. See the Pi Atelier log for details.");
  }
}

/** What happened to a proposal after "Review diff and save". `undefined` for a declined dialog (nothing to say). */
export function applyResultText(result: ApplyResult, file: string): string | undefined {
  if (result.ok) return l10n.t("Saved {0}.", file);
  switch (result.reason) {
    case "declined":
      return undefined;
    case "stale":
      return l10n.t("{0} changed on disk, so the change was prepared again. Review it again.", file);
    case "parse-error":
      return l10n.t("{0} is not valid JSON. Nothing was written.", file);
    case "validation-failed":
      return l10n.t("Pi reported a problem with the new {0}. The previous version was restored.", file);
    case "write-failed":
      return l10n.t("{0} could not be written.", file);
    case "untrusted-workspace":
      return l10n.t("Project files are not edited in Restricted Mode.");
    case "not-found":
      return l10n.t("The file or the entry no longer exists.");
  }
}

function param(item: ProposalSummaryItem, key: string): string {
  const value = item.params?.[key];
  return value === undefined ? "" : String(value);
}

/** One line of a proposal's summary (the same texts as the consent dialog). */
export function summaryText(item: ProposalSummaryItem): string {
  switch (item.code) {
    case "provider-added":
      return l10n.t("Add provider {0}", param(item, "providerId"));
    case "provider-updated":
      return l10n.t("Change provider {0}", param(item, "providerId"));
    case "provider-removed":
      return l10n.t("Remove provider {0}", param(item, "providerId"));
    case "model-added":
      return l10n.t("Add model {0}", param(item, "modelKey"));
    case "model-updated":
      return l10n.t("Change model {0}", param(item, "modelKey"));
    case "model-removed":
      return l10n.t("Remove model {0}", param(item, "modelKey"));
    case "default-model-set":
      return l10n.t("Make {0} the default model", param(item, "modelKey"));
    case "compaction-override-set":
      return l10n.t("Set compaction for {0}", param(item, "modelKey"));
    case "compaction-override-removed":
      return l10n.t("Remove the compaction setting for {0}", param(item, "modelKey"));
    case "mcp-server-added":
      return l10n.t("Add MCP server {0}", param(item, "server") || param(item, "name"));
    case "mcp-server-updated":
      return l10n.t("Change MCP server {0}", param(item, "server") || param(item, "name"));
    case "mcp-server-removed":
      return l10n.t("Remove MCP server {0}", param(item, "server") || param(item, "name"));
    case "mcp-exposure-set":
      return l10n.t("Change how MCP server {0} exposes its tools", param(item, "server") || param(item, "name"));
    case "mcp-enabled-set":
      return l10n.t("Enable or disable MCP server {0}", param(item, "server") || param(item, "name"));
    case "file-created":
      return l10n.t("Create {0}", param(item, "path"));
  }
}

// ---- Models -------------------------------------------------------------------------------------------

export function serverKindLabel(kind: ServerKind | undefined): string {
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
      return l10n.t("OpenAI-compatible server");
  }
}

export function endpointStatusText(endpoint: EndpointVM): string {
  switch (endpoint.status) {
    case "probing":
      return l10n.t("Checking…");
    case "absent":
      return l10n.t("Not running");
    case "needs-key":
      return l10n.t("Needs an API key");
    case "not-model-server":
      return l10n.t("Not a model server");
    case "ok":
      return endpoint.models.length === 1 ? l10n.t("1 model") : l10n.t("{0} models", endpoint.models.length);
  }
}

export function endpointSourceText(source: EndpointVM["source"]): string {
  switch (source) {
    case "default-port":
      return l10n.t("Default port");
    case "models-json":
      return l10n.t("From models.json");
    case "environment":
      return l10n.t("From the environment");
    case "user":
      return l10n.t("Added by you");
  }
}

export function modelWarningText(code: ModelWarningCode): string {
  switch (code) {
    case "reasoning-in-content":
      return l10n.t(
        "Thinking may arrive inside the answer text, which Pi does not separate. Start the server with a reasoning format that separates it.",
      );
    case "reasoning-unverified":
      return l10n.t("The server says the model can reason, but that was not verified: it is added without reasoning.");
    case "context-unknown":
      return l10n.t("The server does not report the context length in use: enter it.");
    case "router-mode":
      return l10n.t("llama.cpp router mode: Pi's built-in llama.cpp provider also works with this server.");
    case "model-not-loaded":
      return l10n.t("Not loaded, so some values are missing.");
    case "no-tool-support":
      return l10n.t("The model's chat template does not support tool calls.");
  }
}

/** `integer` formats the latency (milliseconds). */
export function healthText(health: ModelHealth, integer: (value: number) => string): string {
  switch (health.state) {
    case "unknown":
      return l10n.t("Not checked");
    case "ok":
      return health.latencyMs === undefined
        ? l10n.t("Reachable")
        : l10n.t("Reachable ({0} ms)", integer(health.latencyMs));
    case "unreachable":
      return l10n.t("No answer. If the server runs through an SSH tunnel, check the tunnel.");
    case "loading":
      return l10n.t("The server is still loading the model.");
    case "auth-failed":
      return health.key
        ? keyProblemText(health.key)
        : l10n.t("The server refused the API key that Pi sends (apiKey in models.json).");
    case "ctx-drift":
      return l10n.t(
        "The server runs a {0}-token context, but models.json declares {1}.",
        health.actual,
        health.configured,
      );
  }
}

/** Why Pi cannot get its key. Same texts as the host's (src/host/services/models/vscode.ts). */
export function keyProblemText(problem: ModelKeyProblem): string {
  switch (problem.kind) {
    case "env-unset":
      return l10n.t(
        "Pi cannot get the API key: {0} is not set in Pi's environment.",
        problem.names.map((name) => `$${name}`).join(", "),
      );
    case "command-failed":
      return l10n.t("Pi cannot get the API key: the apiKey command in models.json failed.");
  }
}

export function compatReasonText(reason: CompatSuggestion["reason"]): string {
  switch (reason) {
    case "no-usage-in-stream":
      return l10n.t("The server does not report token usage while streaming.");
    case "no-finish-reason":
      return l10n.t("The server does not report why an answer ended.");
    case "reasoning-in-content":
      return l10n.t("Thinking arrives inside the answer text.");
    case "reasoning-effort-rejected":
      return l10n.t("The server rejects reasoning_effort.");
    case "developer-role-rejected":
      return l10n.t("The server rejects the developer role.");
    case "max-completion-tokens-rejected":
      return l10n.t("The server rejects max_completion_tokens.");
  }
}

// ---- MCP ----------------------------------------------------------------------------------------------

export function exposureLabel(exposure: McpExposure): string {
  switch (exposure) {
    case "direct":
      return l10n.t({ message: "Direct", comment: ["MCP tool exposure: declared to the model like built-in tools"] });
    case "deferred":
      return l10n.t({ message: "Deferred", comment: ["MCP tool exposure: found with tool_search first"] });
    case "codemode":
      return l10n.t({ message: "Code mode", comment: ["MCP tool exposure: called from codemode scripts"] });
    case "hidden":
      return l10n.t({ message: "Hidden", comment: ["MCP tool exposure: registered but unreachable"] });
  }
}

export function exposureDescription(exposure: McpExposure): string {
  switch (exposure) {
    case "direct":
      return l10n.t(
        "Declared to the model like built-in tools. Best for small local models; every declared tool costs context on each request.",
      );
    case "deferred":
      return l10n.t(
        "Found with tool_search, then declared. Needs a two-step call; worth it from a 32k context window.",
      );
    case "codemode":
      return l10n.t(
        "Pi's default: called from JavaScript (codemode) scripts. Needs a model that writes code reliably.",
      );
    case "hidden":
      return l10n.t("Registered but unreachable. Combine with per-tool exposure to declare only a few tools.");
  }
}

export function connectionStateText(state: McpConnectionState | undefined, enabled: boolean): string {
  if (!enabled) return l10n.t("Disabled");
  switch (state) {
    case undefined:
      return l10n.t("Not checked");
    case "disabled":
      return l10n.t("Disabled");
    case "connecting":
      return l10n.t("Connecting");
    case "connected":
      return l10n.t("Connected");
    case "needs-auth":
      return l10n.t("Needs sign-in");
    case "failed":
      return l10n.t("Failed");
    case "disconnected":
      return l10n.t("Disconnected");
    case "closed":
      return l10n.t("Closed");
  }
}

export function mcpValidationText(code: McpErrorCode, name: string, detail: string | undefined): string {
  switch (code) {
    case "invalid-name":
      return l10n.t('"{0}": names may contain only letters, digits, _ and -.', name);
    case "namespace-clash":
      return l10n.t(
        '"{0}" clashes with the existing server "{1}" (names that differ only in - and _ count as the same).',
        name,
        detail ?? "",
      );
    case "sse-unsupported":
      return l10n.t('"{0}" uses the legacy SSE transport, which Pi does not support.', name);
    case "missing-transport":
      return l10n.t('"{0}" needs a command or a URL.', name);
    case "invalid-url":
      return l10n.t('"{0}": the URL must start with http:// or https://.', name);
    case "auth-in-project":
      return l10n.t('"{0}": "auth" is only allowed in the user-level mcp.json.', name);
    case "override-without-base":
      return l10n.t('"{0}": the project file adjusts a server that the user-level mcp.json does not define.', name);
    case "workspace-path-global":
      return l10n.t(
        '"{0}" runs files of this workspace, so it can only be added to the project\'s .pi/mcp.json, not to every project.',
        name,
      );
    default:
      return l10n.t('"{0}" is not valid for Pi ({1}).', name, detail ? `${code}: ${detail}` : code);
  }
}

export function importWarningText(code: McpImportWarningCode, detail: string | undefined): string {
  const d = detail ?? "";
  switch (code) {
    case "renamed":
      return l10n.t("Renamed for Pi.");
    case "default-dropped":
      return l10n.t("Pi has no default-value syntax for variables: the default of {0} was dropped.", d);
    case "variable-not-expanded":
      return l10n.t("Pi does not expand variables in {0}.", d);
    case "unknown-variable":
      return l10n.t("{0} has no equivalent here and was kept as text.", d);
    case "input-needs-env":
      return l10n.t("Set the environment variable {0} for Pi.", d);
    case "env-file-dropped":
      return l10n.t("envFile is not supported and was dropped.");
    case "auto-approve-dropped":
      return l10n.t("Automatic approval is not carried over: Pi Atelier asks as usual.");
    case "dropped-keys":
      return l10n.t("Keys without an equivalent were dropped: {0}", d);
  }
}

export function importSkipText(reason: McpImportSkipReason, suggestedUrl: string | undefined): string {
  switch (reason) {
    case "sse":
      return suggestedUrl
        ? l10n.t("Uses SSE, which Pi does not support. The server may also answer at {0}.", suggestedUrl)
        : l10n.t("Uses SSE, which Pi does not support.");
    case "unsupported-transport":
      return l10n.t("Uses a transport Pi does not support.");
    case "invalid":
      return l10n.t("Not a valid entry for Pi.");
  }
}

// ---- Web ----------------------------------------------------------------------------------------------

export function webTestFailureText(code: string | undefined, provider: string): string {
  switch (code) {
    case "no-key":
      return l10n.t("No API key is set for {0}.", provider);
    case "no-searxng-url":
      return l10n.t("No SearXNG URL is set.");
    case "unauthorized":
      return l10n.t("{0} rejected the API key.", provider);
    case "rate-limited":
      return l10n.t("{0} is limiting requests. Try again later.", provider);
    case "searxng-json-disabled":
      return l10n.t('SearXNG refused JSON output. Add "json" to search.formats in its settings.yml.');
    case "timeout":
      return l10n.t("{0} did not answer in time.", provider);
    case "network":
      return l10n.t("Could not connect to {0}.", provider);
    default: {
      const status = /^http-(\d+)$/.exec(code ?? "")?.[1];
      return status
        ? l10n.t("{0} answered with HTTP {1}.", provider, status)
        : l10n.t("{0} sent an unexpected response.", provider);
    }
  }
}

export function localFetchLabel(policy: LocalFetchPolicy): string {
  switch (policy) {
    case "never":
      return l10n.t("Never fetch local or private addresses");
    case "ask":
      return l10n.t("Ask every time");
    case "always":
      return l10n.t("Treat them like any other address");
  }
}

// ---- Permissions --------------------------------------------------------------------------------------

/** The mode's name. Same keys (message + comment) as the chat's mode picker, so the translation is shared. */
export function modeLabel(mode: PermissionMode): string {
  switch (mode) {
    case "ask":
      return l10n.t({ message: "Ask", comment: ["Name of an approval mode"] });
    case "acceptEdits":
      return l10n.t({ message: "Auto-edit", comment: ["Name of an approval mode"] });
    case "auto":
      return l10n.t({ message: "Auto (Pi native)", comment: ["Name of an approval mode"] });
    case "plan":
      return l10n.t({ message: "Plan", comment: ["Name of an approval mode"] });
  }
}

export function modeDescription(mode: PermissionMode): string {
  switch (mode) {
    case "ask":
      return l10n.t("Confirm edits (with a diff), shell commands and other tools that change things");
    case "acceptEdits":
      return l10n.t("Edits inside the workspace run without asking");
    case "auto":
      return l10n.t("Nothing asks: every tool runs without confirmation (Pi's native behavior)");
    case "plan":
      return l10n.t("Read-only: explore and propose a plan");
  }
}

export function ruleScopeLabel(scope: PermissionRuleScope): string {
  switch (scope) {
    case "session":
      return l10n.t("This session");
    case "workspace":
      return l10n.t("This workspace");
    case "user":
      return l10n.t("All workspaces");
  }
}

export function ruleEffectLabel(effect: "allow" | "deny"): string {
  return effect === "allow" ? l10n.t("Allow") : l10n.t("Deny");
}
