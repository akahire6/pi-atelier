// Renders the README screenshots (media/screenshots/*.png), the README art (media/readme/*.png: the hero composite and
// the architecture diagram, from the HTML in media/src/readme/) and the extension icon (media/icon.png) with
// Playwright's Chromium. Nothing here ships in the VSIX; run it by hand after a visible UI change:
//
//   node scripts/screenshots.mjs                # everything (the art last: the hero is made of screenshots)
//   node scripts/screenshots.mjs icon           # only the icon
//   node scripts/screenshots.mjs shots <name>   # only the screenshots whose name contains <name>
//   node scripts/screenshots.mjs art            # only the README art
//
// Screenshots come from the webview state galleries (src/webview/harness/gallery.html and
// src/webview/settings/harness/gallery.html), which render fixture scenarios frozen in time with the real
// components. A Vite dev server is started in-process on a free port. Japanese shots use the shipped Japanese
// bundle (l10n/bundle.l10n.ja.json) instead of the harness's small test bundle.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "media/screenshots");
const [mode = "all", only = ""] = process.argv.slice(2);

/** Sidebar width of a typical VS Code window, and a device scale of 2 so the PNGs stay sharp on HiDPI screens. */
const SIDEBAR = 420;
const SCALE = 2;

/**
 * Each shot is one gallery cell. `entry` is the cell's `data-gallery-entry`; `page` the gallery; `query` the gallery's
 * URL parameters (theme, locale, size, filter).
 */
const SHOTS = [
  {
    name: "chat-tools",
    page: "src/webview/harness/gallery.html",
    entry: "final/tools-read-bash",
    query: { theme: "dark", locale: "en", width: SIDEBAR, height: 720 },
  },
  {
    name: "edit-approval",
    page: "src/webview/harness/gallery.html",
    entry: "at/edit-approval/3000",
    query: { theme: "dark", locale: "en", width: SIDEBAR, height: 800, all: 1 },
  },
  {
    name: "settings-models",
    page: "src/webview/settings/harness/gallery.html",
    entry: "settings/models",
    query: { theme: "dark", locale: "en", width: 760 },
  },
  {
    name: "chat-japanese.ja",
    page: "src/webview/harness/gallery.html",
    entry: "final/japanese-cjk",
    query: { theme: "dark", locale: "ja", width: SIDEBAR, height: 720 },
  },
  {
    name: "edit-approval.ja",
    page: "src/webview/harness/gallery.html",
    entry: "at/edit-approval/3000",
    // The Japanese dock wraps to more lines; a little more height keeps the tool card's header in view.
    query: { theme: "dark", locale: "ja", width: SIDEBAR, height: 880, all: 1 },
  },
  {
    name: "settings-models.ja",
    page: "src/webview/settings/harness/gallery.html",
    entry: "settings/models",
    query: { theme: "dark", locale: "ja", width: 760 },
  },
  // README highlights (the feature grid).
  ...["en", "ja"].flatMap((locale) => {
    const suffix = locale === "ja" ? ".ja" : "";
    return [
      {
        name: `plan-card${suffix}`,
        page: "src/webview/harness/gallery.html",
        entry: "approval/plan-card",
        query: { theme: "dark", locale, width: SIDEBAR, height: 800 },
      },
      {
        name: `incognito${suffix}`,
        page: "src/webview/harness/gallery.html",
        entry: "at/incognito-chat/0",
        query: { theme: "dark", locale, width: SIDEBAR, height: 380, all: 1 },
      },
      {
        name: `settings-permissions${suffix}`,
        page: "src/webview/settings/harness/gallery.html",
        entry: "settings/permissions",
        query: { theme: "dark", locale, width: 760 },
      },
      {
        name: `mention-popup${suffix}`,
        page: "src/webview/harness/gallery.html",
        entry: "composer/mention-popup",
        query: { theme: "dark", locale, width: SIDEBAR, height: 560 },
      },
      {
        name: `settings-mcp${suffix}`,
        page: "src/webview/settings/harness/gallery.html",
        entry: "settings/mcp",
        query: { theme: "dark", locale, width: 760 },
      },
    ];
  }),
];

/** Makes the chat harness's `ja` locale use the real Japanese bundle (the harness only has a small test bundle). */
function realJapaneseBundle() {
  const bundle = fs.readFileSync(path.join(root, "l10n/bundle.l10n.ja.json"), "utf8");
  return {
    name: "pia-screenshots-ja-bundle",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/src/webview/harness/l10n.ts")) return null;
      if (!code.includes("JA_BUNDLE")) throw new Error("screenshots: src/webview/harness/l10n.ts has no JA_BUNDLE");
      return { code: `${code}\nObject.assign(JA_BUNDLE, ${bundle});\n`, map: null };
    },
  };
}

async function startServer() {
  const server = await createServer({
    configFile: path.join(root, "vite.config.mts"),
    root,
    logLevel: "warn",
    server: { host: "127.0.0.1", port: 0, strictPort: false, open: false },
    plugins: [realJapaneseBundle()],
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("screenshots: the dev server has no port");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function shoot(browser, origin, shot) {
  const lang = shot.query.locale === "ja" ? "ja-JP" : "en-US";
  const context = await browser.newContext({
    viewport: { width: 1400, height: 1000 },
    deviceScaleFactor: SCALE,
    locale: lang,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const query = new URLSearchParams({ ...shot.query, filter: shot.entry });
  await page.goto(`${origin}/${shot.page}?${query}`, { waitUntil: "networkidle" });
  const cell = page.locator(`[data-gallery-entry="${shot.entry}"]`).first();
  await cell.waitFor({ state: "visible", timeout: 30_000 });
  const frame = cell.locator(".gx-frame");
  // Let fonts, Shiki highlighting and lazy bodies settle.
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);
  // Hide the caret and any focus ring so the shot is stable.
  await page.addStyleTag({ content: "*{caret-color:transparent!important}" });
  const file = path.join(outDir, `${shot.name}.png`);
  await frame.screenshot({ path: file, animations: "disabled" });
  await context.close();
  if (errors.length > 0) throw new Error(`screenshots: ${shot.name}: ${errors.join("; ")}`);
  console.log(`wrote ${path.relative(root, file)}`);
}

/** Renders media/icon.svg's 256 px PNG (the Marketplace wants at least 128 px). */
async function renderIcon(browser) {
  const svg = fs.readFileSync(path.join(root, "media/src/icon.svg"), "utf8");
  const page = await browser.newPage({ viewport: { width: 256, height: 256 }, deviceScaleFactor: 1 });
  await page.setContent(
    `<!doctype html><html><head><style>html,body{margin:0;background:transparent}svg{display:block;width:256px;height:256px}</style></head><body>${svg}</body></html>`,
  );
  const file = path.join(root, "media/icon.png");
  await page.locator("svg").screenshot({ path: file, omitBackground: true });
  await page.close();
  console.log(`wrote ${path.relative(root, file)}`);
}

/**
 * README art: each HTML page in media/src/readme/ in English and Japanese. A page with `[data-art]` elements gives one
 * image per element (media/readme/<data-art>[.ja].png); any other page gives media/readme/<name>[.ja].png.
 */
const ART = ["hero", "architecture", "features"];

async function renderArt(browser) {
  const artDir = path.join(root, "media/readme");
  fs.mkdirSync(artDir, { recursive: true });
  for (const name of ART) {
    for (const lang of ["en", "ja"]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 });
      const url = new URL(`file://${path.join(root, "media/src/readme", `${name}.html`)}`);
      url.searchParams.set("lang", lang);
      await page.goto(url.href, { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() =>
        Promise.all([...document.images].map((img) => (img.complete ? null : img.decode().catch(() => null)))),
      );
      const broken = await page.evaluate(() => [...document.images].filter((img) => img.naturalWidth === 0).length);
      if (broken > 0) throw new Error(`screenshots: ${name} (${lang}): ${broken} image(s) did not load`);
      const suffix = lang === "ja" ? ".ja" : "";
      const parts = await page.locator("[data-art]").all();
      const targets =
        parts.length > 0
          ? await Promise.all(parts.map(async (part) => ({ part, base: await part.getAttribute("data-art") })))
          : [{ part: page.locator("body"), base: name }];
      for (const { part, base } of targets) {
        const file = path.join(artDir, `${base}${suffix}.png`);
        await part.screenshot({ path: file, animations: "disabled" });
        console.log(`wrote ${path.relative(root, file)}`);
      }
      await page.close();
    }
  }
}

/**
 * Playwright's own Chromium when it is installed (`npx playwright install chromium`). Otherwise the newest Chromium
 * that another Playwright version left in the browser cache, or the one named by PIA_CHROMIUM.
 */
async function launchChromium() {
  if (process.env.PIA_CHROMIUM) return chromium.launch({ executablePath: process.env.PIA_CHROMIUM });
  try {
    return await chromium.launch();
  } catch (err) {
    const cache =
      process.env.PLAYWRIGHT_BROWSERS_PATH ||
      (process.platform === "darwin"
        ? path.join(os.homedir(), "Library/Caches/ms-playwright")
        : process.platform === "win32"
          ? path.join(os.homedir(), "AppData/Local/ms-playwright")
          : path.join(os.homedir(), ".cache/ms-playwright"));
    const candidates = fs.existsSync(cache)
      ? fs
          .readdirSync(cache)
          .filter((d) => /^chromium-\d+$/.test(d))
          .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
          .map((d) => chromiumExecutable(path.join(cache, d)))
          .filter((p) => p && fs.existsSync(p))
      : [];
    if (candidates.length === 0) throw err;
    console.warn(`Playwright's Chromium is not installed; using ${candidates[0]}`);
    return chromium.launch({ executablePath: candidates[0] });
  }
}

function chromiumExecutable(dir) {
  if (process.platform === "darwin") {
    for (const arch of ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"]) {
      const app = path.join(dir, arch, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
      if (fs.existsSync(app)) return app;
    }
    return null;
  }
  if (process.platform === "win32") return path.join(dir, "chrome-win64", "chrome.exe");
  return path.join(dir, "chrome-linux64", "chrome");
}

const browser = await launchChromium();
try {
  if (mode === "all" || mode === "icon") await renderIcon(browser);
  if (mode === "all" || mode === "shots") {
    fs.mkdirSync(outDir, { recursive: true });
    const { server, origin } = await startServer();
    try {
      for (const shot of SHOTS.filter((s) => s.name.includes(only))) await shoot(browser, origin, shot);
    } finally {
      await server.close();
    }
  }
  if (mode === "all" || mode === "art") await renderArt(browser);
} finally {
  await browser.close();
}
