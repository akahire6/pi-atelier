import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakePages, SJIS_TEXT, startFakePages } from "../../../test/mocks/fake-search";
import { charsetFromContentType, decodeBody, detectCharset, guessCharset, normalizeCharset } from "./charset";

// 日本語のページです。 in each encoding.
const SJIS = Buffer.from([
  0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x82, 0xcc, 0x83, 0x79, 0x81, 0x5b, 0x83, 0x57, 0x82, 0xc5, 0x82, 0xb7, 0x81,
  0x42,
]);
const EUC = Buffer.from([
  0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec, 0xa4, 0xce, 0xa5, 0xda, 0xa1, 0xbc, 0xa5, 0xb8, 0xa4, 0xc7, 0xa4, 0xb9, 0xa1,
  0xa3,
]);

const ascii = (text: string) => Buffer.from(text, "ascii");

describe("charset detection", () => {
  it("normalizes common and non-standard labels", () => {
    expect(normalizeCharset("Shift_JIS")).toBe("shift_jis");
    expect(normalizeCharset("x-sjis")).toBe("shift_jis");
    expect(normalizeCharset("CP932")).toBe("shift_jis");
    expect(normalizeCharset("EUC-JP")).toBe("euc-jp");
    expect(normalizeCharset('"utf-8"')).toBe("utf-8");
    expect(normalizeCharset("no-such-charset")).toBeUndefined();
  });

  it("reads the Content-Type charset", () => {
    expect(charsetFromContentType("text/html; charset=Shift_JIS")).toBe("shift_jis");
    expect(charsetFromContentType('text/html;charset="euc-jp"')).toBe("euc-jp");
    expect(charsetFromContentType("text/html")).toBeUndefined();
  });

  it("prefers BOM, then header, then <meta>, then a guess", () => {
    const withMeta = Buffer.concat([ascii('<html><head><meta charset="euc-jp"></head><body>'), EUC]);
    expect(detectCharset(withMeta, "text/html", true)).toBe("euc-jp");
    expect(detectCharset(withMeta, "text/html; charset=shift_jis", true)).toBe("shift_jis");
    expect(
      detectCharset(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), withMeta]), "text/html; charset=shift_jis", true),
    ).toBe("utf-8");
    const httpEquiv = ascii('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">');
    expect(detectCharset(httpEquiv, "text/html", true)).toBe("shift_jis");
    expect(detectCharset(ascii('<?xml version="1.0" encoding="EUC-JP"?><a/>'), "application/xml", true)).toBe("euc-jp");
  });

  it("ignores <meta> in plain text", () => {
    expect(detectCharset(ascii('<meta charset="euc-jp">'), "text/plain", false)).toBe("utf-8");
  });

  it("guesses Shift_JIS and EUC-JP when nothing is declared", () => {
    expect(guessCharset(Buffer.from("日本語", "utf8"))).toBe("utf-8");
    expect(guessCharset(SJIS)).toBe("shift_jis");
    expect(guessCharset(EUC)).toBe("euc-jp");
    expect(decodeBody(SJIS, "text/plain", false)).toBe(SJIS_TEXT);
    expect(decodeBody(EUC, "text/plain", false)).toBe(SJIS_TEXT);
  });
});

describe("the fake Shift_JIS page (charset only in <meta>)", () => {
  let pages: FakePages;
  beforeAll(async () => {
    pages = await startFakePages();
  });
  afterAll(async () => {
    await pages.close();
  });

  it("decodes to the expected Japanese text", async () => {
    const response = await fetch(`${pages.url}/sjis`);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(decodeBody(bytes, response.headers.get("content-type") ?? undefined, true)).toContain(SJIS_TEXT);
  });
});
