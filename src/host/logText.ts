// Text for the extension's log (the "Pi Atelier" output channel). Logs never need secret values (security audit
// B-13), so anything that looks like one is hidden. Best effort: a secret in an unusual shape can still pass.
//
//   redactSecrets(text)   `Bearer …`, `token=…`, `api_key: …`, `"access_token": "…"` and URLs' user info hidden
//   logText(text)         one line for the log: invisible characters shown as ⟨U+…⟩, URL queries, credential
//                         variables (`OVSX_PAT=…`) and credential options (`--token …`, `-u user:pass`) hidden, cut
//   logUrl(href)          a URL without user info, query or fragment

import { revealHiddenText } from "@shared/hiddenChars";

/** Longest text `logText` keeps, in code points. */
export const LOG_TEXT_MAX = 300;

/**
 * Text for the log with credentials hidden: `Bearer …`, `token=…`, `api_key: …`, `"access_token": "…"`, and URLs'
 * user info (security audit B-13). Best effort: logs never need these values.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 ***")
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|token|secret|password|code)["']?\s*[:=]\s*["']?)[^"'\s&,}]{4,}/gi,
      "$1***",
    )
    .replace(/(https?:\/\/)[^/@\s:]+:[^/@\s]+@/g, "$1***@");
}

/** A word that names a credential: `GH_TOKEN`, `apiKey`, `OVSX_PAT`, `--client-secret`, `DB_PASSWORD`, … */
const CREDENTIAL_NAME = /(?:key|token|secret|passw(?:or)?d|pass|credential|auth|(?:^|[_-])pat)$/i;

/** A quoted or bare shell word. */
const WORD = String.raw`(?:"[^"]*"|'[^']*'|[^\s"';&|]+)`;

/**
 * One line of model-written text (a shell command, a path, a rule pattern) as the log shows it: invisible characters
 * become visible labels (the log must show what will run, security audit A-1), whitespace runs become one space,
 * credentials are hidden and the result is cut at `max` code points.
 */
export function logText(text: string, max = LOG_TEXT_MAX): string {
  const visible = revealHiddenText(text).replace(/\s+/g, " ").trim();
  // `redactSecrets` first: run after the rules below, it would take `***;` for a value and eat the `;`.
  const redacted = redactSecrets(visible)
    // Query strings carry keys under any name (`?key=…`, `&sig=…`).
    .replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, "$1?…")
    // `NAME=value` where the name is a credential (environment assignments, `--name=value`).
    .replace(new RegExp(String.raw`(^|[\s"'])((?:--?)?[A-Za-z_][\w-]*)=(${WORD})`, "g"), (all, lead, name) =>
      CREDENTIAL_NAME.test(name) ? `${lead}${name}=***` : all,
    )
    // `--token value`, `--api-key value`.
    .replace(new RegExp(String.raw`(^|\s)(--?[A-Za-z][\w-]*)(\s+)(${WORD})`, "g"), (all, lead, option, gap, value) =>
      CREDENTIAL_NAME.test(option) && !String(value).startsWith("-") ? `${lead}${option}${gap}***` : all,
    )
    // curl's `-u user:password`.
    .replace(/(^|\s)(-u|--user)(\s+)("[^"]*"|'[^']*'|\S+)/g, "$1$2$3***");
  const chars = Array.from(redacted);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : redacted;
}

/** A URL for the log: scheme, host, port and path only (no user info, no query or fragment, which may hold keys). */
export function logUrl(href: string): string {
  try {
    const url = new URL(href);
    const rest = url.search !== "" || url.hash !== "" ? "?…" : "";
    return logText(`${url.protocol}//${url.host}${url.pathname}${rest}`);
  } catch {
    return logText(href.replace(/[?#].*$/s, "?…"));
  }
}
