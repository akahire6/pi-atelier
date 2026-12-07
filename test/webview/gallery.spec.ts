// Every gallery cell renders without errors, and axe finds no serious or critical WCAG 2.1 A/AA violation in it,
// in each VS Code theme kind. The galleries render frozen fixture scenarios with the real components
// (src/webview/harness/gallery.html for the chat, src/webview/settings/harness/gallery.html for the settings page).
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

type Theme = "dark" | "light" | "hcDark" | "hcLight";
type Locale = "en" | "ja";

interface GalleryCase {
  name: string;
  path: string;
  theme: Theme;
  locale: Locale;
  /** At least this many cells: a gallery that suddenly renders far fewer cells is broken. */
  minCells: number;
}

const THEMES: Theme[] = ["dark", "light", "hcDark", "hcLight"];
const GALLERIES = [
  { name: "chat", path: "src/webview/harness/gallery.html", minCells: 80 },
  { name: "settings", path: "src/webview/settings/harness/gallery.html", minCells: 5 },
];

const CASES: GalleryCase[] = [
  ...GALLERIES.flatMap((g) => THEMES.map((theme): GalleryCase => ({ ...g, theme, locale: "en" }))),
  ...GALLERIES.map((g): GalleryCase => ({ ...g, theme: "dark", locale: "ja" })),
];

/** Impacts that fail the test. Moderate and minor ones are printed as annotations. */
const BLOCKING = new Set(["serious", "critical"]);

async function openGallery(page: Page, c: GalleryCase): Promise<{ errors: string[]; cells: number }> {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    // Failed loads are reported with their URL below; Chromium's console line for them has none.
    if (msg.type() === "error" && !msg.text().startsWith("Failed to load resource")) {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && new URL(res.url()).pathname !== "/favicon.ico") {
      errors.push(`HTTP ${res.status()}: ${res.url()}`);
    }
  });
  page.on("requestfailed", (req) => errors.push(`request failed: ${req.url()} (${req.failure()?.errorText})`));
  // `all=1` also renders the intermediate states of the chat gallery.
  const query = new URLSearchParams({ theme: c.theme, locale: c.locale, all: "1" });
  await page.goto(`/${c.path}?${query}`, { waitUntil: "networkidle" });
  const cells = page.locator("[data-gallery-entry]");
  await expect(cells.first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  // Let lazy bodies, Markdown and code highlighting settle.
  await page.waitForTimeout(1500);
  return { errors, cells: await cells.count() };
}

for (const c of CASES) {
  test(`${c.name} gallery renders and passes axe (${c.theme}, ${c.locale})`, async ({ page }, info) => {
    const { errors, cells } = await openGallery(page, c);
    expect(cells, "number of gallery cells").toBeGreaterThanOrEqual(c.minCells);
    expect(errors, "errors while rendering the gallery").toEqual([]);

    const result = await new AxeBuilder({ page })
      .include("[data-gallery-entry]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    const summarize = (v: (typeof result.violations)[number]) =>
      `${v.impact} ${v.id}: ${v.help} (${v.nodes.length}) e.g. ${v.nodes
        .slice(0, 3)
        .map((n) => `${n.target.join(" ")} ${n.html.slice(0, 240)}`)
        .join(" | ")}`;
    for (const v of result.violations.filter((v) => !BLOCKING.has(v.impact ?? ""))) {
      info.annotations.push({ type: "axe", description: summarize(v) });
    }
    const blocking = result.violations.filter((v) => BLOCKING.has(v.impact ?? "")).map(summarize);
    expect(blocking, "serious or critical axe violations").toEqual([]);
  });
}
