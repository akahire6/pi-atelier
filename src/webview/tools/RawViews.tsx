// The two raw views every card has (design §7.1, "nothing is cut"): the arguments exactly as the model produced
// them, and the result exactly as the model received it. Cut arguments (`argsRef`) and deferred results are
// fetched with `body.get`; control characters are made visible; copy takes the original text.

import type { ToolCallVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { useMemo, useState } from "react";
import { useFormat } from "../platform";
import { Badge, IconButton } from "../ui";
import { BodyGate, useBodyBlocks } from "./BodyLoader";
import { CopyButton, isSettled, Note, RawText } from "./common";
import { ImageThumb } from "./ImageThumb";
import { blocksText, blockToText, prettyJson } from "./parse";

function ArgsText({ text, streaming }: { text: string; streaming: boolean }) {
  const format = useFormat();
  const [pretty, setPretty] = useState(false);
  const formatted = useMemo(() => (streaming ? undefined : prettyJson(text)), [text, streaming]);
  const shown = pretty && formatted !== undefined ? formatted : text;
  return (
    <div className="pia-tool__raw-view">
      <div className="pia-tool__raw-bar">
        <span className="pia-muted">
          {l10n.t("{0} characters", format.integer(text.length))}
          {streaming ? ` · ${l10n.t("still arriving")}` : ""}
        </span>
        <span className="pia-tool__raw-actions">
          {formatted !== undefined && (
            <IconButton
              icon="word-wrap"
              label={l10n.t("Pretty-print JSON")}
              pressed={pretty}
              onClick={() => setPretty(!pretty)}
            />
          )}
          <CopyButton text={text} label={l10n.t("Copy raw arguments")} />
        </span>
      </div>
      {text === "" ? (
        <Note>{streaming ? l10n.t("No arguments yet.") : l10n.t("The arguments are empty.")}</Note>
      ) : (
        <RawText text={shown} label={l10n.t("Raw arguments")} />
      )}
    </div>
  );
}

export function RawArguments({ call }: { call: ToolCallVM }) {
  const state = useBodyBlocks(call.argsRef ? { deferred: call.argsRef } : undefined);
  const streaming = call.phase === "args";
  if (!call.argsRef) return <ArgsText text={call.argsText} streaming={streaming} />;
  return <BodyGate state={state}>{(blocks) => <ArgsText text={blocksText(blocks)} streaming={false} />}</BodyGate>;
}

function NoResult({ call }: { call: ToolCallVM }) {
  if (call.phase === "denied") {
    return (
      <div className="pia-tool__raw-view">
        <Note icon="circle-slash">{l10n.t("The tool did not run. The model received this refusal:")}</Note>
        {call.denied?.reason ? (
          <RawText text={call.denied.reason} label={l10n.t("Refusal sent to the model")} />
        ) : (
          <Note>{l10n.t("No refusal text was recorded.")}</Note>
        )}
      </div>
    );
  }
  if (call.phase === "aborted")
    return <Note>{l10n.t("No result: the run was stopped before the tool finished.")}</Note>;
  if (isSettled(call)) return <Note>{l10n.t("No result was recorded for this call.")}</Note>;
  return <Note>{l10n.t("No result yet.")}</Note>;
}

export function RawResult({ call }: { call: ToolCallVM }) {
  const format = useFormat();
  const result = call.result;
  const state = useBodyBlocks(result?.body);
  if (!result) return <NoResult call={call} />;
  return (
    <BodyGate state={state}>
      {(blocks) => {
        const all = blocks.map(blockToText).join("\n");
        return (
          <div className="pia-tool__raw-view">
            <div className="pia-tool__raw-bar">
              <span className="pia-muted">
                {l10n.t("≈{0} tok", format.tokens(result.estTokens))}
                {" · "}
                {blocks.length === 1 ? l10n.t("1 block") : l10n.t("{0} blocks", blocks.length)}
              </span>
              {result.isError && <Badge tone="error">{l10n.t("Error result")}</Badge>}
              <span className="pia-tool__raw-actions">
                <CopyButton text={all} label={l10n.t("Copy raw result")} />
              </span>
            </div>
            {blocks.length === 0 && <Note>{l10n.t("The result is empty.")}</Note>}
            {blocks.map((block, index) => {
              switch (block.t) {
                case "text":
                  // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
                  return <RawText key={index} text={block.text} label={l10n.t("Raw result")} />;
                case "image":
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
                    <div key={index}>
                      <RawText text={blockToText(block)} />
                      <ImageThumb image={block.image} />
                    </div>
                  );
                default:
                  // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
                  return <RawText key={index} text={blockToText(block)} />;
              }
            })}
          </div>
        );
      }}
    </BodyGate>
  );
}
