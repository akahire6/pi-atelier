// The rows that are not user or assistant messages (design §7.4): `!` shell commands, compaction and branch-summary
// dividers, extension (custom) messages, the system prompt row, and host notices.

import type {
  BranchSummaryRowVM,
  CompactionRowVM,
  CustomRowVM,
  NoticeRowVM,
  ResultBlock,
  SystemRowVM,
  UserBashRowVM,
} from "@shared/protocol/viewmodel";
import * as l10n from "@vscode/l10n";
import { memo, type ReactNode } from "react";
import { Markdown } from "../markdown";
import { characterCount, useBody, useExpanded, useSend } from "../platform";
import { Terminal } from "../tools";
import { Badge, Button, Codicon, Collapsible, Spinner } from "../ui";
import { useTranscriptView } from "./context";
import { compactionReason, noticeIcon, noticeText } from "./labels";
import { RowMeta, type RowPosition, RowShell } from "./RowShell";

function blocksText(blocks: readonly ResultBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.t) {
        case "text":
          return block.text;
        case "json":
          return JSON.stringify(block.value, null, 2);
        case "resource":
          return block.title ? `${block.title} <${block.uri}>` : block.uri;
        case "image":
          return `[${block.image.name ?? block.image.mime}]`;
        default:
          return "";
      }
    })
    .join("\n");
}

// --- `!` shell command ------------------------------------------------------------------------

function BashOutput({ row, open }: { row: UserBashRowVM; open: boolean }) {
  const deferred = "deferred" in row.body ? row.body.deferred : null;
  const body = useBody(open && deferred ? deferred.key : null);
  const { format } = useTranscriptView();
  const label = l10n.t("Output of {0}", row.command);
  if (row.running) return <Terminal text={row.tail ?? ""} label={label} follow maxLines={12} />;
  if (!deferred && "inline" in row.body) {
    const text = blocksText(row.body.inline);
    return text ? (
      <Terminal text={text} label={label} />
    ) : (
      <p className="pia-muted pia-bash__empty">{l10n.t("No output")}</p>
    );
  }
  if (body.status === "ready" && body.value) return <Terminal text={blocksText(body.value)} label={label} />;
  if (body.status === "error") {
    return (
      <div className="pia-bash__load" role="alert">
        <span>{l10n.t("Could not load the output ({0}).", format.bytes(deferred?.bytes ?? 0))}</span>
        <Button size="sm" icon="refresh" onClick={body.retry}>
          {l10n.t("Retry")}
        </Button>
      </div>
    );
  }
  return (
    <div className="pia-bash__load" role="status">
      <Spinner />
      <span>{l10n.t("Loading {0}…", format.bytes(deferred?.bytes ?? 0))}</span>
    </div>
  );
}

export const UserBashRow = memo(function UserBashRow({ row, position }: { row: UserBashRowVM; position: RowPosition }) {
  const send = useSend();
  const { density } = useTranscriptView();
  const failed = row.exitCode !== undefined && row.exitCode !== 0;
  const [open, setOpen] = useExpanded(row.id, row.running || failed || density !== "focus");
  return (
    <RowShell row={row} position={position} className="pia-row--bash">
      <Collapsible.Root open={open} onOpenChange={setOpen} className="pia-bash">
        <div className="pia-bash__head">
          <Collapsible.Trigger className="pia-bash__trigger">
            <Codicon name="terminal" />
            <span className="pia-bash__command pia-mono">{`$ ${row.command}`}</span>
          </Collapsible.Trigger>
          <RowMeta row={row} />
          {row.excluded ? (
            <Badge tone="outline" icon="eye-closed" title={l10n.t("The output was not added to the model's context")}>
              {l10n.t("Output not in context")}
            </Badge>
          ) : (
            <Badge tone="outline" icon="eye" title={l10n.t("The output was added to the model's context")}>
              {l10n.t("Output in context")}
            </Badge>
          )}
          {row.running && (
            <>
              <Spinner label={l10n.t("Running")} />
              <Button size="sm" variant="ghost" icon="debug-stop" onClick={() => send({ kind: "bash.abort" })}>
                {l10n.t("Stop")}
              </Button>
            </>
          )}
          {row.cancelled && <Badge tone="warning">{l10n.t("Cancelled")}</Badge>}
          {!row.running && row.exitCode !== undefined && (
            <Badge tone={failed ? "error" : "success"} icon={failed ? "error" : "check"}>
              {l10n.t("exit {0}", row.exitCode)}
            </Badge>
          )}
        </div>
        <Collapsible.Panel>
          <BashOutput row={row} open={open} />
          {(row.truncated || row.fullOutputPath) && (
            <p className="pia-bash__note">
              {row.truncated && <span>{l10n.t("The output was truncated by the shell tool.")} </span>}
              {row.fullOutputPath && (
                <button
                  type="button"
                  className="pia-link"
                  onClick={() => send({ kind: "open.file", path: row.fullOutputPath ?? "" })}
                >
                  {l10n.t("Open the full output")}
                </button>
              )}
            </p>
          )}
        </Collapsible.Panel>
      </Collapsible.Root>
    </RowShell>
  );
});

// --- dividers ----------------------------------------------------------------------------------

function Divider({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <div className="pia-divider">
      <span className="pia-divider__line" aria-hidden="true" />
      <span className="pia-divider__label">
        <Codicon name={icon} />
        {children}
      </span>
      <span className="pia-divider__line" aria-hidden="true" />
    </div>
  );
}

function Summary({ id, text, label, defaultOpen }: { id: string; text: string; label: string; defaultOpen: boolean }) {
  const [open, setOpen] = useExpanded(id, defaultOpen);
  if (!text) return null;
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="pia-summary">
      <Collapsible.Trigger className="pia-summary__trigger">{label}</Collapsible.Trigger>
      <Collapsible.Panel className="pia-summary__panel">
        <Markdown text={text} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export const CompactionRow = memo(function CompactionRow({
  row,
  position,
}: {
  row: CompactionRowVM;
  position: RowPosition;
}) {
  const { density, format } = useTranscriptView();
  let title: string;
  if (row.running) title = l10n.t("Compacting the context…");
  else if (row.error) title = l10n.t("Compaction failed");
  else if (row.tokensBefore !== undefined && row.tokensAfter !== undefined)
    title = l10n.t(
      "Compacted {0} → {1} tok ({2})",
      format.tokens(row.tokensBefore),
      format.tokens(row.tokensAfter),
      compactionReason(row.reason),
    );
  else title = l10n.t("Compacted ({0})", compactionReason(row.reason));
  return (
    <RowShell row={row} position={position} className="pia-row--divider">
      <Divider icon={row.error ? "error" : "fold"}>
        {row.running && <Spinner />}
        <span>{title}</span>
        <RowMeta row={row} />
      </Divider>
      {!row.running && !row.error && (
        <p className="pia-divider__hint">{l10n.t("Messages above this line are no longer sent to the model.")}</p>
      )}
      {row.error && <pre className="pia-divider__error pia-mono">{row.error}</pre>}
      <Summary
        id={`${row.id}:summary`}
        text={row.summary}
        label={l10n.t("Summary that replaced them")}
        defaultOpen={density === "verbose"}
      />
    </RowShell>
  );
});

export const BranchSummaryRow = memo(function BranchSummaryRow({
  row,
  position,
}: {
  row: BranchSummaryRowVM;
  position: RowPosition;
}) {
  const { density } = useTranscriptView();
  return (
    <RowShell row={row} position={position} className="pia-row--divider">
      <Divider icon="git-branch">
        <span>{l10n.t("Summary of the branch you left")}</span>
        <RowMeta row={row} />
      </Divider>
      <Summary
        id={`${row.id}:summary`}
        text={row.summary}
        label={l10n.t("Show summary")}
        defaultOpen={density === "verbose"}
      />
    </RowShell>
  );
});

// --- extension messages, system, notices ------------------------------------------------------

export const CustomRow = memo(function CustomRow({ row, position }: { row: CustomRowVM; position: RowPosition }) {
  return (
    <RowShell row={row} position={position} className="pia-row--custom">
      <div className="pia-custom__head">
        <Badge tone="outline" icon="extensions">
          {row.customType}
        </Badge>
        {!row.display && (
          <Badge tone="warning" icon="eye-closed">
            {l10n.t("Not shown to the user, but sent to the model")}
          </Badge>
        )}
        <RowMeta row={row} />
      </div>
      <Markdown text={row.text} className="pia-custom__text" />
    </RowShell>
  );
});

function SystemBody({ row }: { row: SystemRowVM }) {
  const { format } = useTranscriptView();
  const deferred = row.body && "deferred" in row.body ? row.body.deferred : null;
  const [showFull, setShowFull] = useExpanded(`${row.id}:full`, false);
  const body = useBody(showFull && deferred ? deferred.key : null);
  const inline = row.body && "inline" in row.body ? blocksText(row.body.inline) : null;
  return (
    <div className="pia-system">
      <table className="pia-system__sections">
        <caption className="pia-sr-only">{l10n.t("Sections of the system prompt")}</caption>
        <tbody>
          {row.sections.map((section) => (
            <tr key={section.name}>
              <th scope="row">{section.name}</th>
              <td>{characterCount(section.chars, format)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {row.toolsAdded.length > 0 && (
        <p className="pia-system__tools">
          <span>{l10n.t("Tools:")}</span>{" "}
          {row.toolsAdded.map((tool) => (
            <Badge key={tool} tone="outline">
              {tool}
            </Badge>
          ))}
        </p>
      )}
      {row.toolsRemoved.length > 0 && (
        <p className="pia-system__tools">
          <span>{l10n.t("Removed tools:")}</span>{" "}
          {row.toolsRemoved.map((tool) => (
            <Badge key={tool} tone="outline">
              <del>{tool}</del>
            </Badge>
          ))}
        </p>
      )}
      {inline !== null && <pre className="pia-system__text pia-mono">{inline}</pre>}
      {deferred && !showFull && (
        <Button size="sm" icon="cloud-download" onClick={() => setShowFull(true)}>
          {l10n.t("Load the full text ({0})", format.bytes(deferred.bytes))}
        </Button>
      )}
      {deferred && showFull && body.status === "ready" && body.value && (
        <pre className="pia-system__text pia-mono">{blocksText(body.value)}</pre>
      )}
      {deferred && showFull && (body.status === "loading" || body.status === "idle") && (
        <div className="pia-bash__load" role="status">
          <Spinner />
          <span>{l10n.t("Loading {0}…", format.bytes(deferred.bytes))}</span>
        </div>
      )}
      {deferred && showFull && body.status === "error" && (
        <Button size="sm" icon="refresh" onClick={body.retry}>
          {l10n.t("Retry")}
        </Button>
      )}
    </div>
  );
}

export const SystemRow = memo(function SystemRow({ row, position }: { row: SystemRowVM; position: RowPosition }) {
  const { density, format } = useTranscriptView();
  const [open, setOpen] = useExpanded(row.id, density === "verbose");
  return (
    <RowShell row={row} position={position} className="pia-row--system">
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <Collapsible.Trigger className="pia-system__trigger">
          <Codicon name="settings-gear" />
          <span>{l10n.t("System prompt and tools")}</span>
          {row.estTokens !== undefined && (
            <span className="pia-muted">{l10n.t("≈{0} tok", format.tokens(row.estTokens))}</span>
          )}
        </Collapsible.Trigger>
        <Collapsible.Panel>
          <SystemBody row={row} />
        </Collapsible.Panel>
      </Collapsible.Root>
    </RowShell>
  );
});

export const NoticeRow = memo(function NoticeRow({ row, position }: { row: NoticeRowVM; position: RowPosition }) {
  return (
    <RowShell row={row} position={position} className="pia-row--notice">
      <div className="pia-notice" data-level={row.level}>
        <Codicon name={noticeIcon(row.level)} className="pia-notice__icon" />
        <div className="pia-notice__body">
          <span>{noticeText(row)}</span>
          <RowMeta row={row} />
          {row.text && <div className="pia-notice__text pia-prose">{row.text}</div>}
        </div>
      </div>
    </RowShell>
  );
});
