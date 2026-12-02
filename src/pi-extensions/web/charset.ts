// Character set detection and decoding for fetched pages, including Shift_JIS and EUC-JP.
//
// Order: byte order mark, the `charset` of the Content-Type header, a `<meta>` declaration (HTML) or the
// XML declaration within the first 4 KB, then a guess: UTF-8 if the bytes are valid UTF-8, else whichever of
// Shift_JIS / EUC-JP decodes without errors (preferring the one that yields more kana), else windows-1252.

/** Labels some servers use that the WHATWG Encoding Standard does not know. */
const LABEL_ALIASES: Record<string, string> = {
  cp932: "shift_jis",
  "shift-jis": "shift_jis",
  sjis: "shift_jis",
  "x-sjis": "shift_jis",
  "windows-932": "shift_jis",
  eucjp: "euc-jp",
  euc_jp: "euc-jp",
  "x-euc": "euc-jp",
  utf8: "utf-8",
};

/** A label TextDecoder accepts (normalized), or undefined. */
export function normalizeCharset(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const cleaned = label
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  if (cleaned === "") return undefined;
  const candidate = LABEL_ALIASES[cleaned] ?? cleaned;
  try {
    return new TextDecoder(candidate).encoding;
  } catch {
    return undefined;
  }
}

/** `charset` parameter of a Content-Type header. */
export function charsetFromContentType(contentType: string | undefined): string | undefined {
  const match = /;\s*charset\s*=\s*("?)([^";\s]+)\1/i.exec(contentType ?? "");
  return normalizeCharset(match?.[2]);
}

function bomCharset(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return undefined;
}

/** Charset declared inside the document (`<meta charset>`, `<meta http-equiv>` or `<?xml encoding?>`). */
export function sniffDeclaredCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const meta = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([A-Za-z0-9_:.+-]+)/i.exec(head);
  if (meta) {
    const found = normalizeCharset(meta[1]);
    if (found) return found;
  }
  const xml = /^\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([A-Za-z0-9_.:+-]+)["']/i.exec(head);
  return normalizeCharset(xml?.[1]);
}

function decodesCleanly(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function kanaCount(text: string): number {
  let count = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x3040 && code <= 0x30ff) count++;
  }
  return count;
}

/** Guess for undeclared bytes. */
export function guessCharset(bytes: Uint8Array): string {
  if (decodesCleanly(bytes, "utf-8") !== undefined) return "utf-8";
  const sample = bytes.subarray(0, 64 * 1024);
  const candidates = ["shift_jis", "euc-jp"]
    .map((encoding) => ({ encoding, text: decodesCleanly(sample, encoding) }))
    .filter((c): c is { encoding: string; text: string } => c.text !== undefined);
  if (candidates.length === 1) return (candidates[0] as { encoding: string }).encoding;
  if (candidates.length === 2) {
    const [a, b] = candidates as [{ encoding: string; text: string }, { encoding: string; text: string }];
    return kanaCount(b.text) > kanaCount(a.text) ? b.encoding : a.encoding;
  }
  return "windows-1252";
}

/** The charset to decode a response with. `isMarkup` enables `<meta>` / XML declaration sniffing. */
export function detectCharset(bytes: Uint8Array, contentType: string | undefined, isMarkup: boolean): string {
  return (
    bomCharset(bytes) ??
    charsetFromContentType(contentType) ??
    (isMarkup ? sniffDeclaredCharset(bytes) : undefined) ??
    guessCharset(bytes)
  );
}

/** Decodes a response body to text (invalid sequences become U+FFFD). */
export function decodeBody(bytes: Uint8Array, contentType: string | undefined, isMarkup: boolean): string {
  const charset = detectCharset(bytes, contentType, isMarkup);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
