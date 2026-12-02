// Unknown tools, toolSearch and anything without a dedicated card: the arguments as a JSON tree (or the raw text
// when they do not parse) and the result blocks.

import * as l10n from "@vscode/l10n";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { type CardBodyProps, Note, RawText, ResultBlocks, StreamingArgs } from "../common";
import { JsonTree } from "../JsonTree";

export function GenericCard({ call }: CardBodyProps) {
  const state = useBodyBlocks(call.result?.body);
  if (call.phase === "args") return <StreamingArgs call={call} />;
  return (
    <div className="pia-tool__body-generic">
      <div className="pia-tool__section">
        <div className="pia-tool__section-title">{l10n.t("Arguments")}</div>
        {call.args !== undefined ? (
          <JsonTree value={call.args} label={l10n.t("Arguments")} />
        ) : call.argsText !== "" ? (
          <RawText text={call.argsText} />
        ) : (
          <Note>{l10n.t("No arguments.")}</Note>
        )}
      </div>
      {call.result && (
        <BodyGate state={state}>
          {(blocks) => (
            <div className="pia-tool__section">
              <div className="pia-tool__section-title">{l10n.t("Result")}</div>
              {blocks.length === 0 ? (
                <Note>{l10n.t("The result is empty.")}</Note>
              ) : (
                <ResultBlocks
                  blocks={blocks}
                  {...(call.result?.isError ? { textClass: "pia-tool__raw pia-mono pia-tool__error-text" } : {})}
                />
              )}
            </div>
          )}
        </BodyGate>
      )}
    </div>
  );
}
