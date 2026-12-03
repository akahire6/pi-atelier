// An assistant message (design §7.4): text blocks as streaming Markdown, thinking blocks, tool calls (lane 6's
// ToolCard, or one ToolGroup per turn in the focus density), image blocks, and the footer with model, tokens, speed
// and the status actions (`length` → Continue, `error` → raw error + Retry, `aborted` → Stopped).

import type { AssistantRowVM, ImageBlockVM, RowId, ThinkingBlockVM, ToolBlockVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, type ReactNode } from "react";
import { Markdown } from "../markdown";
import { useExpanded, useImage, useSend } from "../platform";
import { ToolCard, ToolGroup, type ToolRef } from "../tools";
import { Badge, Button, Codicon, Collapsible, Spinner } from "../ui";
import { useTranscriptView } from "./context";
import { RowMeta, type RowPosition, RowShell } from "./RowShell";

/** How tool blocks render in this row. `fold` (focus density): only the turn's group, at its first call. */
export interface ToolLayout {
  fold: boolean;
  /** Set on the row that hosts the turn's group (it holds the group's first call). */
  group?: { key: string; items: readonly ToolRef[] };
}

const CARDS: ToolLayout = { fold: false };

/** The last ~400 characters, for the two-line ticker of a collapsed thinking block. */
function tail(text: string): string {
  return text.length > 400 ? `…${text.slice(-400)}` : text;
}

export const ThinkingBlock = memo(function ThinkingBlock({
  rowId,
  index,
  block,
}: {
  rowId: RowId;
  index: number;
  block: ThinkingBlockVM;
}) {
  const { density, thinking, format } = useTranscriptView();
  const [open, setOpen] = useExpanded(`${rowId}:thinking:${index}`, density === "verbose" || thinking === "expanded");
  const streaming = !block.done;

  let summary: string;
  if (block.redacted) summary = l10n.t("Thinking (hidden by the provider)");
  else if (streaming) summary = l10n.t("Thinking…");
  else {
    const parts: string[] = [];
    if (block.ms !== undefined) parts.push(format.duration(block.ms, { whole: block.ms >= 10_000 }));
    if (block.estTokens !== undefined) parts.push(l10n.t("{0} tok", format.tokens(block.estTokens)));
    summary = parts.length > 0 ? l10n.t("Thought for {0}", parts.join(" · ")) : l10n.t("Thoughts");
  }
  const ticker = !open && !block.redacted && block.text && (streaming || thinking === "preview");

  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="pia-thinking"
      data-streaming={streaming || undefined}
    >
      <Collapsible.Trigger className="pia-thinking__trigger">
        {streaming ? <Spinner /> : <Codicon name="lightbulb" />}
        <span className="pia-thinking__summary">{summary}</span>
      </Collapsible.Trigger>
      {ticker && (
        <div className="pia-thinking__ticker pia-prose" aria-hidden="true">
          <span>{tail(block.text)}</span>
        </div>
      )}
      <Collapsible.Panel className="pia-thinking__panel">
        {block.redacted ? (
          <p className="pia-muted">{l10n.t("The provider did not return the reasoning text.")}</p>
        ) : (
          <Markdown text={block.text} streaming={streaming} className="pia-thinking__text" />
        )}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
});

const ImageBlock = memo(function ImageBlock({ block }: { block: ImageBlockVM }) {
  const image = useImage(block.image.id);
  const { format } = useTranscriptView();
  const name = block.image.name ?? l10n.t("Image");
  if (image.status === "ready" && image.value) {
    return (
      <img
        className="pia-image"
        src={image.value.url}
        alt={name}
        width={block.image.width}
        height={block.image.height}
        loading="lazy"
      />
    );
  }
  return (
    <div className="pia-image pia-image--placeholder" role="img" aria-label={name}>
      {image.status === "error" ? <Codicon name="warning" /> : <Spinner />}
      <span>
        {name} · {format.bytes(block.image.bytes)}
      </span>
    </div>
  );
});

function Footer({ row }: { row: AssistantRowVM }) {
  const send = useSend();
  const { density, showPerf, format } = useTranscriptView();
  const facts: string[] = [];
  if (density !== "focus") {
    if (row.model) facts.push(row.model.name ?? row.model.id);
    // A stopped or failed answer has no usage from the server: Pi reports zeros, which would read as a fact.
    if (row.usage && (row.usage.input > 0 || row.usage.output > 0 || (row.usage.cacheRead ?? 0) > 0)) {
      facts.push(l10n.t("{0} in · {1} out", format.tokens(row.usage.input), format.tokens(row.usage.output)));
      if (row.usage.cacheRead) facts.push(l10n.t("{0} cached", format.tokens(row.usage.cacheRead)));
    }
    if (showPerf && row.perf) {
      if (row.perf.tokPerSec !== undefined) {
        const speed = format.integer(Math.round(row.perf.tokPerSec));
        facts.push(row.perf.estimated ? l10n.t("≈{0} tok/s", speed) : l10n.t("{0} tok/s", speed));
      }
      if (row.perf.ttftMs !== undefined) facts.push(l10n.t("TTFT {0}", format.duration(row.perf.ttftMs)));
    }
  }
  // Intermediate rows (the model called tools and goes on) only show their numbers in the verbose density.
  const showFacts = facts.length > 0 && (row.status !== "toolUse" || density === "verbose");

  let status: ReactNode = null;
  switch (row.status) {
    case "length":
      status = (
        <div className="pia-assistant__status" data-tone="warning">
          <Codicon name="warning" />
          <span>{l10n.t("The answer stopped at the output token limit.")}</span>
          <Button
            size="sm"
            icon="debug-continue"
            onClick={() => send({ kind: "send", text: "continue", delivery: "auto" })}
          >
            {l10n.t("Continue")}
          </Button>
        </div>
      );
      break;
    case "error":
      status = (
        <div className="pia-assistant__status" data-tone="error">
          <Codicon name="error" />
          <span>{l10n.t("The model request failed.")}</span>
          <Button size="sm" icon="refresh" onClick={() => send({ kind: "send", text: "continue", delivery: "auto" })}>
            {l10n.t("Retry")}
          </Button>
          {row.error && <pre className="pia-assistant__error pia-mono">{row.error}</pre>}
        </div>
      );
      break;
    case "aborted":
      status = (
        <div className="pia-assistant__status" data-tone="muted">
          <Codicon name="debug-stop" />
          <span>{l10n.t("Stopped")}</span>
        </div>
      );
      break;
    default:
      break;
  }
  if (!showFacts && !status) return null;
  return (
    <footer className="pia-assistant__footer">
      {status}
      {showFacts && <div className="pia-assistant__facts">{facts.join(" · ")}</div>}
    </footer>
  );
}

function ToolSlot({ block, rowId, layout }: { block: ToolBlockVM; rowId: RowId; layout: ToolLayout }) {
  const { density } = useTranscriptView();
  if (!layout.fold) return <ToolCard call={block.call} rowId={rowId} density={density} />;
  const group = layout.group;
  if (!group || group.items[0]?.call.id !== block.call.id) return null;
  return <ToolGroup items={group.items} density={density} groupKey={group.key} />;
}

export const AssistantRow = memo(function AssistantRow({
  row,
  position,
  tools = CARDS,
}: {
  row: AssistantRowVM;
  position: RowPosition;
  tools?: ToolLayout;
}) {
  const streaming = row.status === "streaming";
  const empty = row.blocks.length === 0;
  return (
    <RowShell row={row} position={position} className="pia-row--assistant">
      {(row.label || row.ts !== undefined) && (
        <div className="pia-assistant__head">
          <RowMeta row={row} />
        </div>
      )}
      <div className="pia-assistant__body">
        {row.blocks.map((block, index) => {
          switch (block.kind) {
            case "text":
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are append-only and positional
              return <Markdown key={index} text={block.text} streaming={!block.done} />;
            case "thinking":
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are append-only and positional
              return <ThinkingBlock key={index} rowId={row.id} index={index} block={block} />;
            case "tool":
              return <ToolSlot key={block.call.id} block={block} rowId={row.id} layout={tools} />;
            case "image":
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are append-only and positional
              return <ImageBlock key={index} block={block} />;
            default:
              return null;
          }
        })}
        {streaming && empty && (
          <div className="pia-assistant__waiting">
            <Spinner />
            <span>{l10n.t("Waiting for the model…")}</span>
          </div>
        )}
        {row.status === "error" && empty && !row.error && <Badge tone="error">{l10n.t("No answer")}</Badge>}
      </div>
      {!streaming && <Footer row={row} />}
    </RowShell>
  );
});
