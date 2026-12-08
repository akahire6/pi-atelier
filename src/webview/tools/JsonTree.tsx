// A small JSON tree for arguments and structured results: nested lists with disclosure buttons (`aria-expanded`),
// not an ARIA tree widget. Long arrays render in pages ("Show 200 more") so nothing is cut silently.

import * as l10n from "@vscode/l10n";
import { memo, useState } from "react";
import { itemCount, keyCount, useFormat } from "../platform";
import { Codicon } from "../ui";

const PAGE = 200;

export interface JsonTreeProps {
  value: unknown;
  /** Levels open by default. */
  openDepth?: number;
  /** Accessible name of the tree. */
  label?: string;
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === "object" && value !== null;
}

function Leaf({ value }: { value: unknown }) {
  if (value === null) return <span className="pia-json__null">null</span>;
  switch (typeof value) {
    case "string":
      return <span className="pia-json__string">{JSON.stringify(value)}</span>;
    case "number":
    case "bigint":
      return <span className="pia-json__number">{String(value)}</span>;
    case "boolean":
      return <span className="pia-json__boolean">{String(value)}</span>;
    case "undefined":
      return <span className="pia-json__null">undefined</span>;
    default:
      return <span>{String(value)}</span>;
  }
}

function Node({ name, value, depth, openDepth }: { name?: string; value: unknown; depth: number; openDepth: number }) {
  const format = useFormat();
  const [open, setOpen] = useState(depth < openDepth);
  const [shown, setShown] = useState(PAGE);
  const key =
    name === undefined ? null : (
      <>
        <span className="pia-json__key">{name}</span>
        <span className="pia-json__punct">: </span>
      </>
    );
  if (!isContainer(value)) {
    return (
      <li className="pia-json__item">
        {key}
        <Leaf value={value} />
      </li>
    );
  }
  const array = Array.isArray(value);
  const entries: [string, unknown][] = array
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value);
  const brackets = array ? ["[", "]"] : ["{", "}"];
  const summary = array ? itemCount(entries.length, format) : keyCount(entries.length, format);
  return (
    <li className="pia-json__item">
      <button
        type="button"
        className="pia-json__toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        disabled={entries.length === 0}
      >
        <Codicon name={open ? "chevron-down" : "chevron-right"} />
        {key}
        <span className="pia-json__punct">{brackets[0]}</span>
        {(!open || entries.length === 0) && (
          <>
            <span className="pia-json__summary">{entries.length === 0 ? "" : summary}</span>
            <span className="pia-json__punct">{brackets[1]}</span>
          </>
        )}
      </button>
      {open && entries.length > 0 && (
        <>
          <ul className="pia-json__children">
            {entries.slice(0, shown).map(([childName, child]) => (
              <Node key={childName} name={childName} value={child} depth={depth + 1} openDepth={openDepth} />
            ))}
            {entries.length > shown && (
              <li className="pia-json__item">
                <button type="button" className="pia-link" onClick={() => setShown(shown + PAGE)}>
                  {l10n.t("Show {0} more", Math.min(PAGE, entries.length - shown))}
                </button>
              </li>
            )}
          </ul>
          <span className="pia-json__punct pia-json__close">{brackets[1]}</span>
        </>
      )}
    </li>
  );
}

export const JsonTree = memo(function JsonTree({ value, openDepth = 2, label }: JsonTreeProps) {
  return (
    <ul className="pia-json pia-mono" aria-label={label ?? l10n.t("Structured data")}>
      <Node value={value} depth={0} openDepth={openDepth} />
    </ul>
  );
});
