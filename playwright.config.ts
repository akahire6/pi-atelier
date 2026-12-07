// Webview UI tests (`npm run test:webview`): Playwright drives the state galleries of the browser dev harness
// (src/webview/harness/gallery.html and src/webview/settings/harness/gallery.html), which render frozen fixture
// scenarios with the real components. No VS Code and no Pi are involved; see docs/TESTING.md.
//
// Chromium: `npx playwright install chromium` once, or set PIA_CHROMIUM to a Chromium or Chrome binary.
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PIA_WEBVIEW_TEST_PORT ?? 5187);
const executablePath = process.env.PIA_CHROMIUM || undefined;

export default defineConfig({
  testDir: "test/webview",
  testMatch: "**/*.spec.ts",
  // The chat gallery renders about a hundred states and axe checks them all: give a slow machine room.
  timeout: 300_000,
  expect: { timeout: 30_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    reducedMotion: "reduce",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: { executablePath } } }],
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/src/webview/harness/gallery.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
