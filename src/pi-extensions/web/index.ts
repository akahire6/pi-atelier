// Pi extension: the bundled `web_search` and `web_fetch` tools (docs/design/services.md section 5).
//
// Loaded with `pi -e web.mjs`. Reads its configuration once, at load: keys from the host's one-time secrets file,
// settings from the environment (and removes the host's variables from `process.env`, see env.ts). Tools are
// registered on `session_start`, after checking
// `pi.getAllTools()`: if another extension already provides a tool with the same name, ours is left out so
// the two do not conflict. The only things imported from Pi are types; the parameter schemas are plain
// JSON Schema.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  WEB_FETCH_DESCRIPTION,
  WEB_FETCH_TOOL,
  WEB_RECENCY,
  WEB_SEARCH_DESCRIPTION,
  WEB_SEARCH_MAX_COUNT,
  WEB_SEARCH_TOOL,
} from "@shared/web";
import type { TSchema } from "typebox";
import { readWebEnvironment } from "./env";
import { loadBundledExtractor } from "./extractor";
import { WebTools } from "./tools";

const SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string" },
    count: { type: "integer", minimum: 1, maximum: WEB_SEARCH_MAX_COUNT, description: "default 5" },
    recency: { type: "string", enum: [...WEB_RECENCY] },
  },
  required: ["query"],
} as const;

const FETCH_PARAMETERS = {
  type: "object",
  properties: {
    url: { type: "string" },
    page: { type: "integer", minimum: 1 },
    find: { type: "string" },
  },
  required: ["url"],
} as const;

const ANNOTATIONS = { readOnlyHint: true, openWorldHint: true } as const;

/** Names of tools that are already registered, or an empty set where Pi cannot tell yet. */
function registeredToolNames(pi: ExtensionAPI): Set<string> {
  try {
    return new Set(pi.getAllTools().map((tool) => tool.name));
  } catch {
    return new Set();
  }
}

export default function piAtelierWeb(pi: ExtensionAPI): void {
  const env = readWebEnvironment();
  if (!env.enabled) return;
  const tools = new WebTools({ env, loadExtractor: loadBundledExtractor });

  let registered = false;
  pi.on("session_start", () => {
    if (registered) return;
    registered = true;
    const taken = registeredToolNames(pi);
    if (!taken.has(WEB_SEARCH_TOOL)) {
      pi.registerTool({
        name: WEB_SEARCH_TOOL,
        label: "Web search",
        description: WEB_SEARCH_DESCRIPTION,
        promptSnippet: "Search the web for current information",
        parameters: SEARCH_PARAMETERS as unknown as TSchema,
        annotations: ANNOTATIONS,
        execute: (_id, params, signal, _onUpdate, ctx) => tools.search(params, signal, ctx),
      });
    }
    if (!taken.has(WEB_FETCH_TOOL)) {
      pi.registerTool({
        name: WEB_FETCH_TOOL,
        label: "Web fetch",
        description: WEB_FETCH_DESCRIPTION,
        promptSnippet: "Read a web page as Markdown",
        parameters: FETCH_PARAMETERS as unknown as TSchema,
        annotations: ANNOTATIONS,
        execute: (_id, params, signal, _onUpdate, ctx) => tools.fetch(params, signal, ctx),
      });
    }
  });

  // One allowance of searches per agent run (a run ends when Pi settles, after retries and continuations).
  pi.on("agent_settled", () => tools.resetRun());
}
