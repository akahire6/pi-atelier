// edit / write: the host's diff preview (provisional while the arguments stream, `preview.final === false`),
// streamed file content for writes, "edited by you", and "open in editor" (`open.diff`).

import * as l10n from "@vscode/l10n";
import { useSend } from "../../platform";
import { Badge, Button, Spinner } from "../../ui";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { CodeView } from "../CodeView";
import { type CardBodyProps, ResultBlocks, StreamingArgs } from "../common";
import { DiffView } from "../DiffView";

export function EditWriteCard({ call }: CardBodyProps) {
  const send = useSend();
  const failed = call.phase === "error" || call.result?.isError === true;
  const state = useBodyBlocks(call.result?.body, failed || !call.preview);
  const preview = call.preview;
  const diff = preview?.t === "diff" ? preview : undefined;
  const code = preview?.t === "code" ? preview : undefined;
  const provisional = diff ? !diff.final : call.phase === "args";
  const canOpenDiff = diff?.final === true && call.phase !== "args" && call.phase !== "denied";
  const openDiff = () => send({ kind: "open.diff", toolCallId: call.id });

  if (!preview && call.phase === "args") return <StreamingArgs call={call} />;

  return (
    <div className="pia-tool__body-edit">
      <div className="pia-tool__line">
        {diff && (
          <span className="pia-tool__stats pia-mono">
            <span className="pia-tool__stat-add">+{diff.diff.added}</span>{" "}
            <span className="pia-tool__stat-del">−{diff.diff.removed}</span>
          </span>
        )}
        {diff?.diff.isNew && <Badge tone="outline">{l10n.t("New file")}</Badge>}
        {call.userEdited && (
          <Badge tone="info" icon="person">
            {l10n.t("Edited by you before approval")}
          </Badge>
        )}
        {provisional && (
          <span className="pia-tool__provisional">
            <Spinner />
            {l10n.t("Provisional: the change is still arriving")}
          </span>
        )}
        {canOpenDiff && (
          <Button size="sm" variant="ghost" icon="diff" className="pia-tool__push" onClick={openDiff}>
            {l10n.t("Open in editor")}
          </Button>
        )}
      </div>
      {diff && <DiffView diff={diff.diff} {...(canOpenDiff ? { onOpen: openDiff } : {})} />}
      {code && (
        <CodeView
          text={code.text}
          startLine={code.startLine ?? 1}
          {...(code.lang || call.file ? { lang: code.lang ?? call.file?.path } : {})}
          highlight={!provisional}
          label={l10n.t("Content of {0}", call.file?.path ?? call.title)}
        />
      )}
      {(failed || !preview) && (
        <BodyGate state={state}>
          {(blocks) => (
            <ResultBlocks
              blocks={blocks}
              {...(failed ? { textClass: "pia-tool__raw pia-mono pia-tool__error-text" } : {})}
            />
          )}
        </BodyGate>
      )}
    </div>
  );
}
