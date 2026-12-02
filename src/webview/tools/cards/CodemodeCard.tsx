// codemode: the script source and a timeline of the calls it made (`children`), each a compact nested card.
// When `childrenResultsPersisted === false` the nested results live only in memory: say so, and mark settled
// children without a result as "result was not saved".

import type { ToolCallVM } from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { CodeView } from "../CodeView";
import { argString, type CardBodyProps, isSettled, Note, ResultBlocks, StreamingArgs } from "../common";

function scriptOf(call: ToolCallVM): { text: string; lang?: string } | undefined {
  if (call.preview?.t === "code")
    return { text: call.preview.text, ...(call.preview.lang ? { lang: call.preview.lang } : {}) };
  const text = argString(call, "script") ?? argString(call, "code");
  return text === undefined ? undefined : { text };
}

export function CodemodeCard({ call, renderNested }: CardBodyProps) {
  const state = useBodyBlocks(call.result?.body);
  const script = scriptOf(call);
  if (call.phase === "args" && !script) return <StreamingArgs call={call} />;
  const children = call.children ?? [];
  const notSaved = call.childrenResultsPersisted === false;
  return (
    <div className="pia-tool__body-codemode">
      {script && (
        <div className="pia-tool__section">
          <div className="pia-tool__section-title">{l10n.t("Script")}</div>
          <CodeView text={script.text} {...(script.lang ? { lang: script.lang } : {})} label={l10n.t("Script")} />
        </div>
      )}
      <div className="pia-tool__section">
        <div className="pia-tool__section-title">
          {children.length === 1
            ? l10n.t("1 call made by the script")
            : l10n.t("{0} calls made by the script", children.length)}
        </div>
        {notSaved && (
          <Note icon="info">
            {l10n.t("Results of these calls are not saved in the session and are gone after a reload.")}
          </Note>
        )}
        {children.length === 0 ? (
          isSettled(call) ? (
            <Note>{l10n.t("The script made no calls.")}</Note>
          ) : null
        ) : (
          <ol className="pia-timeline">
            {children.map((child) => (
              <li key={child.id} className="pia-timeline__item" data-phase={child.phase}>
                {renderNested(child)}
                {notSaved && !child.result && isSettled(child) && child.phase !== "denied" && (
                  <Note>{l10n.t("Result was not saved.")}</Note>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>
      {call.result && (
        <BodyGate state={state}>
          {(blocks) => (
            <div className="pia-tool__section">
              <div className="pia-tool__section-title">{l10n.t("Result")}</div>
              <ResultBlocks
                blocks={blocks}
                {...(call.result?.isError ? { textClass: "pia-tool__raw pia-mono pia-tool__error-text" } : {})}
              />
            </div>
          )}
        </BodyGate>
      )}
    </div>
  );
}
