import { describe, expect, it } from "vitest";
import { encodeJsonLine, JsonlDecoder, type JsonlItem, parseJsonLines } from "./jsonl";

const utf8 = new TextEncoder();
// Built from code points so that no raw line/paragraph separator ever sits in this source file.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

function records(items: JsonlItem[]): unknown[] {
  return items.map((item) => {
    if (item.kind !== "record") throw new Error(`expected a record, got ${item.kind}`);
    return item.value;
  });
}

describe("JsonlDecoder", () => {
  it("emits one record per LF-terminated line", () => {
    const decoder = new JsonlDecoder();
    const items = decoder.push('{"a":1}\n{"b":2}\n');
    expect(records(items)).toEqual([{ a: 1 }, { b: 2 }]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  it("keeps a partial record until its LF arrives", () => {
    const decoder = new JsonlDecoder();
    expect(decoder.push('{"type":"agent_')).toEqual([]);
    expect(decoder.bufferedBytes).toBeGreaterThan(0);
    expect(decoder.push('start"}')).toEqual([]);
    expect(records(decoder.push("\n"))).toEqual([{ type: "agent_start" }]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  it("does not treat U+2028 / U+2029 inside strings as record boundaries", () => {
    const value = { text: `line${LS}separator and paragraph${PS}separator` };
    // Raw (unescaped) separators, exactly as JSON.stringify writes them.
    const raw = `${JSON.stringify(value)}\n`;
    expect(raw).toContain(LS);
    expect(raw).toContain(PS);
    const items = new JsonlDecoder().push(utf8.encode(raw));
    expect(records(items)).toEqual([value]);
  });

  it("accepts CRLF line endings and strips exactly one CR", () => {
    const decoder = new JsonlDecoder();
    expect(records(decoder.push('{"a":1}\r\n{"b":"x\\r"}\r\n'))).toEqual([{ a: 1 }, { b: "x\r" }]);
  });

  it("handles a CR and LF that arrive in different chunks", () => {
    const decoder = new JsonlDecoder();
    expect(decoder.push('{"a":1}\r')).toEqual([]);
    expect(records(decoder.push("\n"))).toEqual([{ a: 1 }]);
  });

  it("decodes multi-byte characters split across chunk boundaries", () => {
    const value = { text: "日本語のテキスト 🎉 ça va" };
    const bytes = utf8.encode(`${JSON.stringify(value)}\n`);
    // Feed one byte at a time: every multi-byte character is split.
    const decoder = new JsonlDecoder();
    const items: JsonlItem[] = [];
    for (let i = 0; i < bytes.length; i++) items.push(...decoder.push(bytes.subarray(i, i + 1)));
    expect(records(items)).toEqual([value]);
  });

  it("decodes a 4-byte character split exactly in the middle", () => {
    const bytes = utf8.encode('{"e":"🎉"}\n');
    const emoji = bytes.indexOf(0xf0);
    const decoder = new JsonlDecoder();
    expect(decoder.push(bytes.subarray(0, emoji + 2))).toEqual([]);
    expect(records(decoder.push(bytes.subarray(emoji + 2)))).toEqual([{ e: "🎉" }]);
  });

  it("does not alias the caller's buffer", () => {
    const decoder = new JsonlDecoder();
    const buffer = utf8.encode('{"a":1');
    decoder.push(buffer);
    buffer.fill(0x20); // caller reuses its buffer
    expect(records(decoder.push("}\n"))).toEqual([{ a: 1 }]);
  });

  it("skips empty and whitespace-only lines", () => {
    const decoder = new JsonlDecoder();
    expect(records(decoder.push('\n\n{"a":1}\n   \n\r\n{"b":2}\n\n'))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("reports a line that is not JSON and keeps going", () => {
    const decoder = new JsonlDecoder();
    const items = decoder.push('not json\n{"ok":true}\n');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "invalid", preview: "not json", bytes: 8 });
    expect(items[1]).toEqual({ kind: "record", value: { ok: true }, bytes: 11 });
  });

  it("truncates the preview of a long invalid line", () => {
    const [item] = new JsonlDecoder().push(`${"x".repeat(1000)}\n`);
    expect(item?.kind).toBe("invalid");
    if (item?.kind === "invalid") expect(item.preview.length).toBeLessThan(250);
  });

  it("reports overflow once, discards the rest of that record and recovers", () => {
    const decoder = new JsonlDecoder({ maxRecordBytes: 16 });
    const first = decoder.push('{"big":"0123456789');
    expect(first).toEqual([{ kind: "overflow", bytes: 18, head: '{"big":"0123456789' }]);
    expect(decoder.bufferedBytes).toBe(0);
    // More of the same oversized record: nothing is buffered, nothing more is reported.
    expect(decoder.push("abcdefghijklmnopqrstuvwxyz")).toEqual([]);
    expect(decoder.bufferedBytes).toBe(0);
    // The LF ends the discarded record; the next record parses normally.
    expect(records(decoder.push('"}\n{"a":1}\n'))).toEqual([{ a: 1 }]);
  });

  it("reports overflow when the limit is crossed by accumulation", () => {
    const decoder = new JsonlDecoder({ maxRecordBytes: 10 });
    expect(decoder.push("123456")).toEqual([]);
    expect(decoder.push("7890")).toEqual([]); // exactly at the limit is fine
    expect(decoder.push("1")).toEqual([{ kind: "overflow", bytes: 11, head: "12345678901" }]);
    expect(decoder.push('\n{"a":1}\n').map((i) => i.kind)).toEqual(["record"]);
  });

  it("keeps only the start of an oversized record, enough to tell which response it was", () => {
    const decoder = new JsonlDecoder({ maxRecordBytes: 2_000 });
    expect(decoder.push(`{"id":"pia-7","type":"response","data":"${"x".repeat(1_000)}`)).toEqual([]);
    const [item] = decoder.push("y".repeat(1_500));
    expect(item?.kind).toBe("overflow");
    if (item?.kind === "overflow") {
      expect(item.head).toHaveLength(512);
      expect(item.head.startsWith('{"id":"pia-7","type":"response"')).toBe(true);
    }
  });

  it("accepts a record of exactly the maximum size", () => {
    const line = '{"a":"bcd"}'; // 11 bytes
    const decoder = new JsonlDecoder({ maxRecordBytes: 11 });
    expect(records(decoder.push(`${line}\n`))).toEqual([{ a: "bcd" }]);
  });

  it("end() flushes a final record without a trailing LF and resets", () => {
    const decoder = new JsonlDecoder();
    expect(decoder.push('{"a":1}\n{"b":2}')).toHaveLength(1);
    expect(records(decoder.end())).toEqual([{ b: 2 }]);
    expect(decoder.bufferedBytes).toBe(0);
    expect(decoder.end()).toEqual([]);
    expect(records(decoder.push('{"c":3}\n'))).toEqual([{ c: 3 }]);
  });

  it("accepts strings and bytes interchangeably", () => {
    const decoder = new JsonlDecoder();
    decoder.push('{"a":');
    expect(records(decoder.push(utf8.encode('"é"}\n')))).toEqual([{ a: "é" }]);
  });

  it("parses several records delivered in one large chunk", () => {
    const lines = Array.from({ length: 500 }, (_, i) => JSON.stringify({ i, text: "あ".repeat(i % 7) }));
    const items = new JsonlDecoder().push(`${lines.join("\n")}\n`);
    expect(items).toHaveLength(500);
    expect(records(items)[499]).toEqual({ i: 499, text: "あ".repeat(499 % 7) });
  });
});

describe("parseJsonLines", () => {
  it("parses a whole file, with or without a final newline", () => {
    expect(records(parseJsonLines('{"type":"session"}\n{"type":"message"}'))).toEqual([
      { type: "session" },
      { type: "message" },
    ]);
  });
});

describe("encodeJsonLine", () => {
  it("writes exactly one LF, at the end", () => {
    const line = encodeJsonLine({ text: "a\nb\r\nc" });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.indexOf("\n")).toBe(line.length - 1);
    expect(JSON.parse(line)).toEqual({ text: "a\nb\r\nc" });
  });

  it("escapes U+2028 / U+2029 and round-trips them", () => {
    const value = { text: `a${LS}b${PS}c` };
    const line = encodeJsonLine(value);
    expect(line).not.toContain(LS);
    expect(line).not.toContain(PS);
    expect(records(new JsonlDecoder().push(line))).toEqual([value]);
  });

  it("round-trips non-ASCII text through the decoder", () => {
    const value = { message: '/pia {"t":"navigate"} 日本語  連続  空白 \'quotes\' "double"' };
    expect(records(new JsonlDecoder().push(encodeJsonLine(value)))).toEqual([value]);
  });

  it("throws for values without a JSON representation", () => {
    expect(() => encodeJsonLine(undefined)).toThrow(TypeError);
    expect(() => encodeJsonLine(() => 1)).toThrow(TypeError);
  });
});
