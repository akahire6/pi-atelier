// Pieces shared by the card bodies: the body props, intents (open file / diff / link, copy), result block views,
// streaming arguments, notes.

import { INTENT_LIMITS } from "@shared/protocol/intents";
import type { Density } from "@shared/protocol/messages";
import type { FileRefVM, ResultBlock, RowId, ToolCallVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { type ReactNode, useCallback } from "react";
import { useAnnounce, useSend } from "../platform";
import { Codicon, IconButton } from "../ui";
import { ImageThumb } from "./ImageThumb";
import { JsonTree } from "./JsonTree";
import { hostOf, visibleControls } from "./parse";

/** Props of every card body in the registry. */
export interface CardBodyProps {
  call: ToolCallVM;
  rowId: RowId;
  density: Density;
  /** Renders a nested call (codemode children) as a compact card. */
  renderNested: (call: ToolCallVM) => ReactNode;
}

export type CardBody = (props: CardBodyProps) => ReactNode;

/** Sends `open.file` for a path (relative to the session's cwd, or absolute) and an optional 1-based range. */
export function useOpenFile(): (path: string, line?: number, endLine?: number) => void {
  const send = useSend();
  return useCallback(
    (path, line, endLine) => {
      if (line === undefined || line < 1) {
        send({ kind: "open.file", path });
      } else if (endLine !== undefined && endLine >= line) {
        send({ kind: "open.file", path, line, endLine });
      } else {
        send({ kind: "open.file", path, line });
      }
    },
    [send],
  );
}

export function openFileRef(open: ReturnType<typeof useOpenFile>, file: FileRefVM): void {
  open(file.abs ?? file.path, file.range?.start, file.range?.end);
}

/** Copies through the host (`copy` intent) and announces it. Null when the text is too large for the intent. */
export function useCopy(): (text: string) => void {
  const send = useSend();
  const announce = useAnnounce();
  return useCallback(
    (text: string) => {
      send({ kind: "copy", text });
      announce(l10n.t("Copied"));
    },
    [send, announce],
  );
}

export function canCopy(text: string): boolean {
  return text.length <= INTENT_LIMITS.textChars;
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const copy = useCopy();
  const ok = canCopy(text);
  return (
    <IconButton
      icon="copy"
      label={ok ? label : l10n.t("Too large to copy; open the raw view instead")}
      disabled={!ok}
      onClick={() => copy(text)}
    />
  );
}

/** A link that opens an external URL through the host (which checks the scheme). */
export function ExternalLink({ url, children }: { url: string; children?: ReactNode }) {
  const send = useSend();
  return (
    <button
      type="button"
      className="pia-link pia-tool__ext-link"
      title={url}
      onClick={() => send({ kind: "open.link", url })}
    >
      {children ?? url}
    </button>
  );
}

/** A small muted line: notices from the tool, hints. */
export function Note({ icon, children, tone }: { icon?: string; children: ReactNode; tone?: "warning" | "error" }) {
  return (
    <p className="pia-tool__note" data-tone={tone}>
      {icon && <Codicon name={icon} />}
      <span className="pia-prose">{children}</span>
    </p>
  );
}

/** Raw text in a `<pre>`, control characters made visible. */
export function RawText({ text, label, className }: { text: string; label?: string; className?: string }) {
  return (
    <pre
      className={className ?? "pia-tool__raw pia-mono"}
      {...(label ? { "aria-label": label } : {})}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
      tabIndex={0}
    >
      {visibleControls(text)}
    </pre>
  );
}

/** The arguments as they stream in: the end of `argsText`, growing. */
export function StreamingArgs({ call }: { call: ToolCallVM }) {
  if (call.argsText === "") return <Note icon="loading">{l10n.t("Waiting for the arguments…")}</Note>;
  return <RawText text={call.argsText} label={l10n.t("Arguments received so far")} />;
}

/** Text, image, JSON and resource blocks of a result, in order. */
export function ResultBlocks({ blocks, textClass }: { blocks: readonly ResultBlock[]; textClass?: string }) {
  return (
    <div className="pia-tool__blocks">
      {blocks.map((block, index) => {
        switch (block.t) {
          case "text":
            return block.text === "" ? null : (
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
              <RawText key={index} text={block.text} {...(textClass ? { className: textClass } : {})} />
            );
          case "image":
            // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
            return <ImageThumb key={index} image={block.image} />;
          case "json":
            // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
            return <JsonTree key={index} value={block.value} />;
          default:
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
              <span key={index} className="pia-tool__chip">
                <Codicon name="link" />
                <ExternalLink url={block.uri}>{block.title ?? hostOf(block.uri)}</ExternalLink>
                {block.mime && <span className="pia-muted">{block.mime}</span>}
              </span>
            );
        }
      })}
    </div>
  );
}

/** The `command` / `path` / … argument when the parsed arguments are an object with that string field. */
export function argString(call: ToolCallVM, key: string): string | undefined {
  const args = call.args;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

export function argNumber(call: ToolCallVM, key: string): number | undefined {
  const args = call.args;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** True once the tool has finished one way or another. */
export function isSettled(call: ToolCallVM): boolean {
  return call.phase === "done" || call.phase === "error" || call.phase === "denied" || call.phase === "aborted";
}
