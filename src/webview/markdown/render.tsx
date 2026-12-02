// Marked tokens → React elements (design §5.4). No HTML strings anywhere: raw HTML in the Markdown is shown as text,
// images become link chips (never fetched, design §16), and links send intents instead of navigating.

import * as l10n from "@vscode/l10n";
import type { Token, Tokens } from "marked";
import { createContext, type ReactNode, useContext } from "react";
import { useSend } from "../platform";
import { Codicon } from "../ui";
import { CodeBlock } from "./CodeBlock";
import { decodeEntities, isOpenFence, type MathToken } from "./lexer";
import { classifyHref, fileRefOf, findFileRefs, intentFor, type LinkTarget } from "./links";
import { MathView } from "./math";

export interface RenderOptions {
  /** `config.renderMath`: render `$…$` with KaTeX (lazy) or show the source. */
  math: boolean;
  /** The block is the growing tail of a streaming message (an unclosed fence stays plain). */
  streaming: boolean;
}

export const RenderOptionsContext = createContext<RenderOptions>({ math: true, streaming: false });

function LinkButton({ target, title, children }: { target: LinkTarget; title: string; children: ReactNode }) {
  const send = useSend();
  return (
    <button
      type="button"
      className={target.kind === "file" ? "pia-link pia-md-link pia-md-link--file" : "pia-link pia-md-link"}
      title={title}
      onClick={(event) => {
        event.preventDefault();
        send(intentFor(target));
      }}
    >
      {children}
    </button>
  );
}

function fileTitle(target: LinkTarget): string {
  if (target.kind === "url") return target.url;
  if (target.line === undefined) return l10n.t("Open {0}", target.path);
  return target.endLine === undefined
    ? l10n.t("Open {0} at line {1}", target.path, target.line)
    : l10n.t("Open {0}, lines {1}–{2}", target.path, target.line, target.endLine);
}

function MdLink({ token, children }: { token: Tokens.Link; children: ReactNode }) {
  const href = decodeEntities(token.href);
  const target = classifyHref(href);
  if (!target) return <span className="pia-md-anchor">{children}</span>;
  const title = token.title ? `${decodeEntities(token.title)}\n${href}` : fileTitle(target);
  return (
    <LinkButton target={target} title={title}>
      {children}
    </LinkButton>
  );
}

/** Markdown images are never fetched (no remote images in the CSP): a chip that opens the link instead. */
function ImageChip({ token }: { token: Tokens.Image }) {
  const send = useSend();
  const href = decodeEntities(token.href);
  const target = classifyHref(href);
  const alt = decodeEntities(token.text) || href;
  const body = (
    <>
      <Codicon name="file-media" />
      <span className="pia-md-image__alt">{alt}</span>
    </>
  );
  if (!target || href.startsWith("streamdown:")) {
    return <span className="pia-md-image">{body}</span>;
  }
  return (
    <button
      type="button"
      className="pia-md-image"
      title={l10n.t("Image (not loaded): {0}", href)}
      onClick={() => send(intentFor(target))}
    >
      {body}
    </button>
  );
}

/** Plain text with workspace file references (`src/a.ts:12`) turned into file links. */
function TextWithRefs({ text }: { text: string }): ReactNode {
  const refs = findFileRefs(text);
  if (refs.length === 0) return text;
  const out: ReactNode[] = [];
  let at = 0;
  for (const ref of refs) {
    if (ref.start > at) out.push(text.slice(at, ref.start));
    out.push(
      <LinkButton key={ref.start} target={ref.target} title={fileTitle(ref.target)}>
        {text.slice(ref.start, ref.end)}
      </LinkButton>,
    );
    at = ref.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

function CodeSpan({ text }: { text: string }) {
  const target = fileRefOf(text);
  const code = <code className="pia-md-codespan">{text}</code>;
  if (!target) return code;
  return (
    <LinkButton target={target} title={fileTitle(target)}>
      {code}
    </LinkButton>
  );
}

function MathInline({ token }: { token: MathToken }) {
  const { math } = useContext(RenderOptionsContext);
  return <MathView tex={token.text} display={token.display} enabled={math} />;
}

function inlineChildren(token: { tokens?: Token[] | undefined; text?: string | undefined }): ReactNode {
  return token.tokens ? renderInline(token.tokens) : decodeEntities(token.text ?? "");
}

/** Inline tokens → React nodes. */
export function renderInline(tokens: readonly Token[]): ReactNode[] {
  return tokens.map((token, i) => {
    const key = i;
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) return <span key={key}>{renderInline(t.tokens)}</span>;
        return <TextWithRefs key={key} text={decodeEntities(t.text)} />;
      }
      case "escape":
        return (token as Tokens.Escape).text;
      case "strong":
        return <strong key={key}>{inlineChildren(token as Tokens.Strong)}</strong>;
      case "em":
        return <em key={key}>{inlineChildren(token as Tokens.Em)}</em>;
      case "del":
        return <del key={key}>{inlineChildren(token as Tokens.Del)}</del>;
      case "codespan":
        return <CodeSpan key={key} text={(token as Tokens.Codespan).text} />;
      case "br":
        return <br key={key} />;
      case "link":
        return (
          <MdLink key={key} token={token as Tokens.Link}>
            {inlineChildren(token as Tokens.Link)}
          </MdLink>
        );
      case "image":
        return <ImageChip key={key} token={token as Tokens.Image} />;
      case "html":
        // Raw HTML is shown as written, never interpreted.
        return (
          <span key={key} className="pia-md-html">
            {token.raw}
          </span>
        );
      case "math":
        return <MathInline key={key} token={token as unknown as MathToken} />;
      case "checkbox":
        return null;
      default:
        return token.raw;
    }
  });
}

function TableBlock({ token }: { token: Tokens.Table }) {
  return (
    <section
      className="pia-md-table"
      aria-label={l10n.t("Table")}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: horizontally scrollable table
      tabIndex={0}
    >
      <table>
        <thead>
          <tr>
            {token.header.map((cell, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: table cells are positional
              <th key={i} style={cell.align ? { textAlign: cell.align } : undefined}>
                {renderInline(cell.tokens)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {token.rows.map((row, r) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: table rows are positional
            <tr key={r}>
              {row.map((cell, c) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: table cells are positional
                <td key={c} style={cell.align ? { textAlign: cell.align } : undefined}>
                  {renderInline(cell.tokens)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ListBlock({ token }: { token: Tokens.List }) {
  const items = token.items.map((item, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: list items are positional
    <li key={i} className={item.task ? "pia-md-task" : undefined}>
      {item.task && (
        <input
          type="checkbox"
          className="pia-md-task__box"
          checked={item.checked === true}
          disabled
          readOnly
          aria-label={item.checked ? l10n.t("Done") : l10n.t("Not done")}
        />
      )}
      {renderBlocks(item.tokens)}
    </li>
  ));
  if (token.ordered) {
    const start = typeof token.start === "number" && token.start !== 1 ? token.start : undefined;
    return <ol start={start}>{items}</ol>;
  }
  return <ul>{items}</ul>;
}

function CodeFence({ token }: { token: Tokens.Code }) {
  const { streaming } = useContext(RenderOptionsContext);
  const open = streaming && isOpenFence(token);
  return <CodeBlock code={token.text} lang={token.lang} open={open} />;
}

function MathBlock({ token }: { token: MathToken }) {
  const { math } = useContext(RenderOptionsContext);
  return <MathView tex={token.text} display enabled={math} />;
}

/** Block tokens → React nodes. */
export function renderBlocks(tokens: readonly Token[]): ReactNode[] {
  return tokens.map((token, i) => renderBlock(token, i));
}

export function renderBlock(token: Token, key: number): ReactNode {
  switch (token.type) {
    case "space":
    case "def":
    case "checkbox":
      return null;
    case "paragraph":
      return <p key={key}>{renderInline((token as Tokens.Paragraph).tokens)}</p>;
    case "text": {
      // Tight list items hold `text` blocks with inline tokens.
      const t = token as Tokens.Text;
      return <span key={key}>{t.tokens ? renderInline(t.tokens) : decodeEntities(t.text)}</span>;
    }
    case "heading": {
      const t = token as Tokens.Heading;
      const level = Math.min(6, Math.max(1, t.depth));
      const Tag = `h${level}` as "h1";
      return (
        <Tag key={key} className="pia-md-heading">
          {renderInline(t.tokens)}
        </Tag>
      );
    }
    case "code":
      return <CodeFence key={key} token={token as Tokens.Code} />;
    case "blockquote":
      return <blockquote key={key}>{renderBlocks((token as Tokens.Blockquote).tokens)}</blockquote>;
    case "list":
      return <ListBlock key={key} token={token as Tokens.List} />;
    case "table":
      return <TableBlock key={key} token={token as Tokens.Table} />;
    case "hr":
      return <hr key={key} />;
    case "html":
      return (
        <p key={key} className="pia-md-html pia-md-html--block">
          {token.raw.replace(/\n+$/, "")}
        </p>
      );
    case "math":
      return <MathBlock key={key} token={token as unknown as MathToken} />;
    default:
      return (
        <p key={key} className="pia-md-html--block">
          {token.raw}
        </p>
      );
  }
}
