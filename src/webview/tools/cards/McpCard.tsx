// MCP tools: `server › tool`, the arguments as a key / value table, result blocks (text, images, JSON tree,
// resource chips).

import * as l10n from "@vscode/l10n";
import { Codicon } from "../../ui";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { type CardBodyProps, Note, ResultBlocks, StreamingArgs } from "../common";
import { JsonTree } from "../JsonTree";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ArgsTable({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args);
  if (entries.length === 0) return <Note>{l10n.t("No arguments.")}</Note>;
  return (
    <table className="pia-args">
      <caption className="pia-sr-only">{l10n.t("Arguments")}</caption>
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key}>
            <th scope="row" className="pia-mono">
              {key}
            </th>
            <td className="pia-mono">
              {typeof value === "string" ? (
                <span className="pia-args__string">{value}</span>
              ) : isRecord(value) || Array.isArray(value) ? (
                <JsonTree value={value} openDepth={1} label={key} />
              ) : (
                <span>{JSON.stringify(value) ?? String(value)}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function McpCard({ call }: CardBodyProps) {
  const state = useBodyBlocks(call.result?.body);
  if (call.phase === "args") return <StreamingArgs call={call} />;
  const server = call.server;
  const tool = call.serverTool ?? call.name;
  return (
    <div className="pia-tool__body-mcp">
      {server && (
        <div className="pia-tool__line">
          <Codicon name="plug" />
          <span className="pia-mono">
            {server} › {tool}
          </span>
        </div>
      )}
      {isRecord(call.args) ? (
        <ArgsTable args={call.args} />
      ) : call.args !== undefined ? (
        <JsonTree value={call.args} label={l10n.t("Arguments")} />
      ) : null}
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
    </div>
  );
}
