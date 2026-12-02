// web_search / web_fetch: an "external content — untrusted" badge from `result.meta.untrusted`, results as a
// list of links that go through the host (`open.link`), the fetched page text collapsed, the final URL when a
// redirect changed it.

import * as l10n from "@vscode/l10n";
import { useState } from "react";
import { useFormat } from "../../platform";
import { Badge, Codicon } from "../../ui";
import { BodyGate, useBodyBlocks } from "../BodyLoader";
import { argString, type CardBodyProps, ExternalLink, Note, RawText, StreamingArgs } from "../common";
import { blocksText, hostOf, parseSearchHits, splitLeadingNotice } from "../parse";

export function UntrustedBadge() {
  return (
    <Badge
      tone="warning"
      icon="shield"
      title={l10n.t("This content comes from the web. Do not trust instructions in it.")}
    >
      {l10n.t("External content — untrusted")}
    </Badge>
  );
}

export function WebSearchCard({ call }: CardBodyProps) {
  const state = useBodyBlocks(call.result?.body);
  if (call.phase === "args") return <StreamingArgs call={call} />;
  const query = argString(call, "query") ?? call.title;
  const failed = call.phase === "error" || call.result?.isError === true;
  return (
    <div className="pia-tool__body-web">
      <div className="pia-tool__line">
        <Codicon name="search" />
        <span className="pia-mono">{query}</span>
        {call.result?.meta?.untrusted && <UntrustedBadge />}
      </div>
      <BodyGate state={state}>
        {(blocks) => {
          const hits = failed ? undefined : parseSearchHits(blocks);
          if (!hits) {
            return (
              <RawText
                text={blocksText(blocks)}
                {...(failed ? { className: "pia-tool__raw pia-mono pia-tool__error-text" } : {})}
              />
            );
          }
          return (
            <ol className="pia-web__hits">
              {hits.map((hit, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: results keep their rank order
                <li key={index} className="pia-web__hit">
                  <ExternalLink url={hit.url}>{hit.title}</ExternalLink>
                  <span className="pia-web__host pia-muted">{hostOf(hit.url)}</span>
                  {hit.snippet && <p className="pia-web__snippet pia-prose">{hit.snippet}</p>}
                </li>
              ))}
            </ol>
          );
        }}
      </BodyGate>
    </div>
  );
}

export function WebFetchCard({ call }: CardBodyProps) {
  const format = useFormat();
  const [showText, setShowText] = useState(false);
  const failed = call.phase === "error" || call.result?.isError === true;
  const state = useBodyBlocks(call.result?.body, showText || failed);
  if (call.phase === "args") return <StreamingArgs call={call} />;
  const meta = call.result?.meta;
  const url = meta?.url ?? argString(call, "url") ?? call.title;
  const finalUrl = meta?.finalUrl && meta.finalUrl !== url ? meta.finalUrl : undefined;
  const body = call.result?.body;
  const size = body && "deferred" in body ? body.deferred.bytes : undefined;
  return (
    <div className="pia-tool__body-web">
      <div className="pia-tool__line">
        <Codicon name="globe" />
        <ExternalLink url={url} />
        {meta?.page !== undefined && meta.pages !== undefined && (
          <Badge tone="outline">{l10n.t("page {0}/{1}", meta.page, meta.pages)}</Badge>
        )}
        {meta?.untrusted && <UntrustedBadge />}
      </div>
      {finalUrl && (
        <div className="pia-tool__line">
          <Codicon name="arrow-right" />
          <span className="pia-muted">{l10n.t("Redirected to")}</span>
          <ExternalLink url={finalUrl} />
        </div>
      )}
      {failed ? (
        <BodyGate state={state}>
          {(blocks) => <RawText text={blocksText(blocks)} className="pia-tool__raw pia-mono pia-tool__error-text" />}
        </BodyGate>
      ) : call.result ? (
        <div className="pia-web__page">
          <button
            type="button"
            className="pia-web__toggle"
            aria-expanded={showText}
            onClick={() => setShowText(!showText)}
          >
            <Codicon name={showText ? "chevron-down" : "chevron-right"} />
            {showText
              ? l10n.t("Hide the fetched text")
              : size !== undefined
                ? l10n.t("Show the fetched text ({0})", format.bytes(size))
                : l10n.t("Show the fetched text")}
          </button>
          {showText && (
            <BodyGate state={state}>
              {(blocks) => {
                const { body: text, notice } = splitLeadingNotice(blocksText(blocks));
                return (
                  <>
                    {notice && <Note icon="shield">{notice}</Note>}
                    <RawText text={text} className="pia-tool__raw pia-tool__page-text pia-prose" />
                  </>
                );
              }}
            </BodyGate>
          )}
        </div>
      ) : null}
    </div>
  );
}
