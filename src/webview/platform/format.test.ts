import { describe, expect, it } from "vitest";
import { formatInteger, formatTime } from "./format";

// 2026-12-08 15:30 local time, and timestamps around it.
const NOW = new Date(2026, 11, 8, 15, 30).getTime();

describe("formatTime", () => {
  it("shows only the time today, the date on earlier days and the year in other years", () => {
    expect(formatTime(new Date(2026, 11, 8, 14, 2).getTime(), "ja", NOW)).toBe("14:02");
    expect(formatTime(new Date(2026, 11, 7, 14, 2).getTime(), "ja", NOW)).toBe("12月7日 14:02");
    expect(formatTime(new Date(2025, 0, 3, 14, 2).getTime(), "ja", NOW)).toBe("2025年1月3日 14:02");
    const today = formatTime(new Date(2026, 11, 8, 14, 2).getTime(), "en", NOW);
    const earlier = formatTime(new Date(2026, 11, 7, 14, 2).getTime(), "en", NOW);
    expect(today).not.toContain("Dec");
    expect(earlier).toContain("Dec 7");
    expect(earlier).toContain("02");
  });

  it("groups digits the locale's way", () => {
    expect(formatInteger(1480, "en")).toBe("1,480");
    expect(formatInteger(1480, "ja")).toBe("1,480");
  });
});
