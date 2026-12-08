// read: `path:range` link, line-numbered content (the host's `code` preview, else the result text), the tool's own
// truncation notice, image results as thumbnails.

import type { ResultBlock } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { lineCount, useFormat } from "../../platform";
import { Badge, Codicon } from "../../ui";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { CodeView } from "../CodeView";
import {
  argNumber,
  argString,
  type CardBodyProps,
  Note,
  openFileRef,
  ResultBlocks,
  StreamingArgs,
  useOpenFile,
} from "../common";
import { ImageThumb } from "../ImageThumb";
import { blocksText, splitTrailingNotice } from "../parse";

function ReadContent({
  blocks,
  startLine,
  lang,
  label,
}: {
  blocks: ResultBlock[];
  startLine: number;
  lang?: string;
  label: string;
}) {
  const images = blocks.filter((block): block is Extract<ResultBlock, { t: "image" }> => block.t === "image");
  const { body, notice } = splitTrailingNotice(blocksText(blocks));
  return (
    <>
      {images.map((block) => (
        <ImageThumb key={block.image.id} image={block.image} />
      ))}
      {body !== "" && <CodeView text={body} startLine={startLine} {...(lang ? { lang } : {})} label={label} />}
      {notice && <Note icon="info">{notice}</Note>}
    </>
  );
}

export function ReadCard({ call }: CardBodyProps) {
  const open = useOpenFile();
  const format = useFormat();
  const preview = call.preview?.t === "code" ? call.preview : undefined;
  const failed = call.phase === "error" || call.result?.isError === true;
  const state = useBodyBlocks(call.result?.body, !preview || failed);
  const path = call.file?.path ?? argString(call, "path");
  const range = call.file?.range;
  const startLine = preview?.startLine ?? range?.start ?? argNumber(call, "offset") ?? 1;
  const label = range ? l10n.t("{0}, lines {1}–{2}", path ?? call.title, range.start, range.end) : (path ?? call.title);

  if (call.phase === "args" && !preview) return <StreamingArgs call={call} />;

  return (
    <div className="pia-tool__body-read">
      {path && (
        <div className="pia-tool__line">
          <Codicon name="file" />
          <button
            type="button"
            className="pia-link pia-mono"
            onClick={() => (call.file ? openFileRef(open, call.file) : open(path))}
          >
            {range ? `${path}:${range.start}-${range.end}` : path}
          </button>
          {call.result?.truncated && <Badge tone="warning">{l10n.t("Truncated by the tool")}</Badge>}
          {call.result?.meta?.lines !== undefined && (
            <span className="pia-muted">{lineCount(call.result.meta.lines, format)}</span>
          )}
        </div>
      )}
      {failed ? (
        <BodyGate state={state}>
          {(blocks) => <ResultBlocks blocks={blocks} textClass="pia-tool__raw pia-mono pia-tool__error-text" />}
        </BodyGate>
      ) : preview ? (
        <CodeView
          text={preview.text}
          startLine={startLine}
          {...(preview.lang || path ? { lang: preview.lang ?? path } : {})}
          label={label}
        />
      ) : (
        <BodyGate state={state} empty={call.phase === "done" ? <Note>{l10n.t("The file is empty.")}</Note> : null}>
          {(blocks) => (
            <ReadContent blocks={blocks} startLine={startLine} {...(path ? { lang: path } : {})} label={label} />
          )}
        </BodyGate>
      )}
      {preview && call.result && "inline" in call.result.body && <ResultImages blocks={call.result.body.inline} />}
    </div>
  );
}

function ResultImages({ blocks }: { blocks: ResultBlock[] }) {
  const images = blocks.filter((block): block is Extract<ResultBlock, { t: "image" }> => block.t === "image");
  if (images.length === 0) return null;
  return (
    <>
      {images.map((block) => (
        <ImageThumb key={block.image.id} image={block.image} />
      ))}
    </>
  );
}
