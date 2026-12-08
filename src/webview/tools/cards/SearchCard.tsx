// grep / find / ls: results grouped by file, `path:line` links (`open.file`), "limit reached" from
// `result.meta.limitReached`, Pi's notices. Falls back to the raw text when the output does not parse.

import type { ResultBlock } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { fileCount, matchCount, useFormat } from "../../platform";
import { Badge, Codicon } from "../../ui";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { argString, type CardBodyProps, Note, RawText, StreamingArgs, useOpenFile } from "../common";
import { blocksText, parseGrep, parsePathList, resolveAgainst } from "../parse";

function GrepResults({ text, base }: { text: string; base: string | undefined }) {
  const open = useOpenFile();
  const format = useFormat();
  const parsed = parseGrep(text);
  if (!parsed) return <RawText text={text} />;
  return (
    <div className="pia-search">
      {parsed.files.map((file) => {
        const path = resolveAgainst(base, file.path);
        return (
          <div key={file.path} className="pia-search__file">
            <div className="pia-search__path">
              <Codicon name="file" />
              <button type="button" className="pia-link pia-mono" onClick={() => open(path)}>
                {file.path}
              </button>
              <span className="pia-muted">{matchCount(file.lines.filter((line) => line.match).length, format)}</span>
            </div>
            <ul className="pia-search__lines pia-mono">
              {file.lines.map((line, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the same line can appear as match and as context
                <li key={index} data-match={line.match || undefined}>
                  <button
                    type="button"
                    className="pia-link pia-search__lineno"
                    aria-label={l10n.t("Open {0} at line {1}", file.path, line.line)}
                    onClick={() => open(path, line.line)}
                  >
                    {line.line}
                  </button>
                  <span className="pia-search__text">{line.text}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {parsed.other.length > 0 && <RawText text={parsed.other.join("\n")} />}
      {parsed.notice && <Note icon="info">{parsed.notice}</Note>}
    </div>
  );
}

function PathResults({ text, base }: { text: string; base: string | undefined }) {
  const open = useOpenFile();
  const list = parsePathList(text);
  if (list.empty) return <Note>{list.empty}</Note>;
  if (list.entries.length === 0) return <RawText text={text} />;
  return (
    <div className="pia-search">
      <ul className="pia-search__paths pia-mono">
        {list.entries.map((entry) => (
          <li key={entry.name}>
            <Codicon name={entry.isDir ? "folder" : "file"} />
            {entry.isDir ? (
              <span>{entry.name}</span>
            ) : (
              <button type="button" className="pia-link" onClick={() => open(resolveAgainst(base, entry.name))}>
                {entry.name}
              </button>
            )}
          </li>
        ))}
      </ul>
      {list.notice && <Note icon="info">{list.notice}</Note>}
    </div>
  );
}

function SearchContent({ call, blocks }: { call: CardBodyProps["call"]; blocks: ResultBlock[] }) {
  const text = blocksText(blocks);
  const base = argString(call, "path");
  if (call.phase === "error" || call.result?.isError) {
    return <RawText text={text} className="pia-tool__raw pia-mono pia-tool__error-text" />;
  }
  if (text.trim() === "") return <Note>{l10n.t("No results.")}</Note>;
  if (call.kind === "grep") {
    if (text.trim() === "No matches found") return <Note>{text.trim()}</Note>;
    return <GrepResults text={text} base={base} />;
  }
  return <PathResults text={text} base={base} />;
}

export function SearchCard({ call }: CardBodyProps) {
  const state = useBodyBlocks(call.result?.body);
  const format = useFormat();
  if (call.phase === "args") return <StreamingArgs call={call} />;
  const meta = call.result?.meta;
  const pattern = argString(call, "pattern");
  return (
    <div className="pia-tool__body-search">
      {(pattern || meta?.limitReached || meta?.matches !== undefined || meta?.files !== undefined) && (
        <div className="pia-tool__line">
          {pattern && <code className="pia-tool__pattern pia-mono">{pattern}</code>}
          {meta?.matches !== undefined && <span className="pia-muted">{matchCount(meta.matches, format)}</span>}
          {meta?.files !== undefined && <span className="pia-muted">{fileCount(meta.files, format)}</span>}
          {meta?.limitReached && <Badge tone="warning">{l10n.t("Limit reached")}</Badge>}
        </div>
      )}
      <BodyGate state={state}>{(blocks) => <SearchContent call={call} blocks={blocks} />}</BodyGate>
    </div>
  );
}
