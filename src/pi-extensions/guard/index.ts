// Pi Atelier guard: caps large tool results by the model's context window (docs/design/services.md §4).
// Loaded last among the `-e` extensions so that it sees final results.
//
//   factory       read and remove PIA_GUARD_CONFIG (kept on globalThis for /reload); no-op when disabled
//   tool_result   read / bash / grep / find / ls / mcp__* above the cap → head (bash: 30 % head + 70 % tail),
//                 the visible marker, and the full text in a 0600 file. Nested calls are skipped: their
//                 results go to the calling tool, not to the model. Web tools budget themselves.
//
// Only `import type` from Pi; see docs/design/services.md §7.

import type { ExtensionAPI, ExtensionContext, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { type ContentPart, capTokensFor, FullOutputStore, readGuardConfig, truncateToolResult } from "./truncate";

/** The subset of Pi's `ToolResultEvent` the guard reads. */
interface ToolResultLike {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
  content: ContentPart[];
  structuredContent?: unknown;
}

function contextWindowOf(ctx: ExtensionContext): number | undefined {
  try {
    const usage = ctx.getContextUsage();
    if (usage && usage.contextWindow > 0) return usage.contextWindow;
  } catch {
    // fall back to the model
  }
  const window = ctx.model?.contextWindow;
  return typeof window === "number" && window > 0 ? window : undefined;
}

export default function piAtelierGuard(pi: ExtensionAPI): void {
  const config = readGuardConfig();
  if (!config.enabled) return;
  const store = new FullOutputStore(config.outputDir);
  store.prune();

  pi.on("tool_result", (event, ctx): ToolResultEventResult | undefined => {
    const result = event as unknown as ToolResultLike;
    if (result.parentToolCallId) return undefined;
    const cut = truncateToolResult({
      toolName: result.toolName,
      input: result.input ?? {},
      content: result.content ?? [],
      structuredContent: result.structuredContent,
      capTokens: capTokensFor(config, contextWindowOf(ctx)),
      store,
      cwd: ctx.cwd,
    });
    if (!cut) return undefined;
    const replacement: Record<string, unknown> = { content: cut.content };
    if (cut.structuredContent !== undefined) replacement.structuredContent = cut.structuredContent;
    return replacement as ToolResultEventResult;
  });
}
