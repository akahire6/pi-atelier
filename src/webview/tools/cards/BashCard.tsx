// bash: `$ command`, ANSI-colored output (live tail while running, following the end), exit code, the tool's
// truncation notice with a link to the full output file.

import * as l10n from "@vscode/l10n";
import { Badge, RevealedText } from "../../ui";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { argString, type CardBodyProps, CopyButton, Note, StreamingArgs, useOpenFile } from "../common";
import { blocksText } from "../parse";
import { Terminal } from "../Terminal";

export function bashCommand(call: CardBodyProps["call"]): string | undefined {
  return argString(call, "command") ?? (call.phase === "args" ? undefined : call.title);
}

export function BashCard({ call }: CardBodyProps) {
  const open = useOpenFile();
  const state = useBodyBlocks(call.result?.body);
  const command = bashCommand(call);
  const tail = call.preview?.t === "terminal" ? call.preview.tail : undefined;
  const exitCode = call.result?.meta?.exitCode;
  const fullOutputPath = call.result?.fullOutputPath;
  const label = l10n.t("Output of {0}", command ?? call.name);

  if (call.phase === "args" && !command) return <StreamingArgs call={call} />;

  return (
    <div className="pia-tool__body-bash">
      {command && (
        <div className="pia-tool__command">
          <pre className="pia-mono">
            <span className="pia-tool__prompt" aria-hidden="true">
              ${" "}
            </span>
            <RevealedText text={command} />
          </pre>
          <CopyButton text={command} label={l10n.t("Copy command")} />
        </div>
      )}
      {call.result ? (
        <BodyGate state={state}>
          {(blocks) => {
            const text = blocksText(blocks);
            return text === "" ? (
              <Note>{l10n.t("No output.")}</Note>
            ) : (
              <Terminal text={text} label={label} className={call.result?.isError ? "pia-term--error" : undefined} />
            );
          }}
        </BodyGate>
      ) : tail !== undefined ? (
        <>
          {call.phase !== "running" && <Note>{l10n.t("Output received before the command stopped:")}</Note>}
          <Terminal text={tail} label={label} follow={call.phase === "running"} maxLines={12} />
        </>
      ) : call.phase === "running" ? (
        <Note>{l10n.t("Waiting for output…")}</Note>
      ) : null}
      {(exitCode !== undefined || call.result?.truncated) && (
        <div className="pia-tool__line">
          {exitCode !== undefined && (
            <Badge tone={exitCode === 0 ? "outline" : "error"}>{l10n.t("exit code {0}", exitCode)}</Badge>
          )}
          {call.result?.truncated && <Badge tone="warning">{l10n.t("Output truncated by the tool")}</Badge>}
          {fullOutputPath && (
            <button type="button" className="pia-link" onClick={() => open(fullOutputPath)}>
              {l10n.t("Open the full output")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
