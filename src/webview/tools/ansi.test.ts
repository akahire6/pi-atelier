import { describe, expect, it } from "vitest";
import { applyCarriageReturns, paletteRgb, parseAnsi, stripAnsi } from "./ansi";

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

describe("parseAnsi", () => {
  it("maps the 16 named colors to token classes", () => {
    const lines = parseAnsi(` ${ESC}[31m❯${ESC}[39m src ${ESC}[1;92mok${ESC}[0m ${ESC}[41;37mbg${ESC}[0m`);
    expect(lines).toHaveLength(1);
    const segments = lines[0] ?? [];
    expect(segments.find((s) => s.text === "❯")?.cls).toBe("pia-ansi-fg-red");
    expect(segments.find((s) => s.text === "ok")?.cls).toBe("pia-ansi-fg-bright-green pia-ansi-bold");
    expect(segments.find((s) => s.text === "bg")?.cls).toBe("pia-ansi-fg-white pia-ansi-bg-red");
    expect(segments.find((s) => s.text === " src ")?.cls).toBeUndefined();
  });

  it("maps 256-color indexes: 0-15 to tokens, the rest to rgb()", () => {
    const [line] = parseAnsi(`${ESC}[38;5;9mA${ESC}[0m${ESC}[38;5;208mB${ESC}[0m${ESC}[48;5;244mC${ESC}[0m`);
    expect(line?.[0]).toMatchObject({ text: "A", cls: "pia-ansi-fg-bright-red" });
    expect(line?.[1]).toMatchObject({ text: "B", style: { color: paletteRgb(208) } });
    expect(line?.[2]).toMatchObject({ text: "C", style: { backgroundColor: "rgb(128, 128, 128)" } });
  });

  it("renders true colors as inline rgb() only where they apply", () => {
    const [line] = parseAnsi(`${ESC}[38;2;10;20;30mtrue${ESC}[0m plain`);
    expect(line?.[0]).toMatchObject({ text: "true", style: { color: "rgb(10, 20, 30)" } });
    expect(line?.[1]).toEqual({ text: " plain" });
  });

  it("keeps colors across line breaks and drops a trailing empty line", () => {
    const lines = parseAnsi(`${ESC}[33mone\ntwo${ESC}[0m\nthree\n`);
    expect(lines.map((line) => line.map((s) => s.text).join(""))).toEqual(["one", "two", "three"]);
    expect(lines[1]?.[0]?.cls).toBe("pia-ansi-fg-yellow");
    expect(lines[2]?.[0]?.cls).toBeUndefined();
  });

  it("removes OSC sequences (titles, hyperlinks) and cursor codes", () => {
    const text = `${ESC}]0;title${BEL}see ${ESC}]8;;https://x.test${BEL}link${ESC}]8;;${ESC}\\ ${ESC}[2K${ESC}[1Gdone`;
    expect(stripAnsi(text)).toBe("see link done");
  });

  it("applies carriage returns like a terminal for progress lines, keeping CRLF as a line break", () => {
    expect(applyCarriageReturns("10%\r50%\r100%\nnext\r\nlast")).toBe("100%\nnext\nlast");
    const [line] = parseAnsi(`${ESC}[32m10%\r100%${ESC}[0m`);
    expect(line).toEqual([{ text: "100%", cls: "pia-ansi-fg-green" }]);
  });
});

describe("paletteRgb", () => {
  it("covers the color cube and the gray ramp", () => {
    expect(paletteRgb(16)).toBe("rgb(0, 0, 0)");
    expect(paletteRgb(231)).toBe("rgb(255, 255, 255)");
    expect(paletteRgb(232)).toBe("rgb(8, 8, 8)");
    expect(paletteRgb(15)).toBeUndefined();
  });
});
