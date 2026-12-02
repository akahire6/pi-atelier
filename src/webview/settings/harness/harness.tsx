// Settings harness (development tool): the real settings app on a mock host that answers every intent and imitates
// its effects. Open /src/webview/settings/harness/index.html with `npm run dev:webview` running.
//   ?fixture=<id>&theme=dark|light|hcDark|hcLight&locale=en|ja|pseudo&width=420|720|1100|fill

import "../../harness/vscode-default.css";
import "../../ui";
import "../../harness/harness.css";
import type { ThemeKind } from "@shared/protocol/messages";
import { StrictMode, useEffect, useReducer, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, THEMES } from "../../harness/themes";
import { SettingsApp } from "../App";
import { createSettingsClient, type SettingsClient } from "../client";
import { SETTINGS_FIXTURES } from "../fixtures";
import { MockSettingsHost } from "./mockHost";
import { applyLocale, type Locale, readQuery, THEME_KINDS, writeQuery } from "./shared";

const WIDTHS = ["420", "720", "1100", "fill"] as const;
type Width = (typeof WIDTHS)[number];

function Harness() {
  const ids = SETTINGS_FIXTURES.map((f) => f.id);
  const [fixtureId, setFixtureId] = useState(readQuery("fixture", ids, "settings/models"));
  const [theme, setTheme] = useState<ThemeKind>(readQuery("theme", THEME_KINDS, "dark"));
  const [locale, setLocale] = useState<Locale>(readQuery("locale", ["en", "ja", "pseudo"] as const, "en"));
  const [width, setWidth] = useState<Width>(readQuery("width", WIDTHS, "1100"));
  const [generation, reload] = useReducer((n: number) => n + 1, 0);
  const [, refreshLog] = useReducer((n: number) => n + 1, 0);
  applyLocale(locale);

  const fixture = SETTINGS_FIXTURES.find((f) => f.id === fixtureId) ?? SETTINGS_FIXTURES[1];
  const [mounted, setMounted] = useState<{ host: MockSettingsHost; client: SettingsClient } | null>(null);

  // Created in the effect (not in render) so that StrictMode's mount → unmount → mount gets a live pair.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` and `locale` recreate the view on purpose
  useEffect(() => {
    if (!fixture) return;
    const host = new MockSettingsHost(fixture.snapshot());
    host.setState({ v: 1, tab: fixture.tab, drafts: fixture.drafts ?? { models: {}, mcp: {} } });
    host.onLog = refreshLog;
    const client = createSettingsClient({ host, locale: locale === "pseudo" ? "en" : locale, theme });
    setMounted({ host, client });
    client.start();
    return () => {
      client.dispose();
      host.dispose();
    };
  }, [fixture, generation, locale]);

  useEffect(() => {
    applyTheme(theme, document.documentElement, document.body);
    writeQuery({ fixture: fixtureId, theme, locale, width });
  }, [fixtureId, theme, locale, width]);

  return (
    <div className="hx">
      <div className="hx-toolbar">
        <div className="hx-row">
          <strong>Settings harness</strong>
          <label>
            State{" "}
            <select value={fixtureId} onChange={(e) => setFixtureId(e.target.value)}>
              {SETTINGS_FIXTURES.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.title}
                </option>
              ))}
            </select>
          </label>
          <label>
            Theme{" "}
            <select value={theme} onChange={(e) => setTheme(e.target.value as ThemeKind)}>
              {THEME_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {THEMES[kind].label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Locale{" "}
            <select value={locale} onChange={(e) => setLocale(e.target.value as Locale)}>
              <option value="en">en</option>
              <option value="ja">ja</option>
              <option value="pseudo">pseudo</option>
            </select>
          </label>
          <label>
            Width{" "}
            <select value={width} onChange={(e) => setWidth(e.target.value as Width)}>
              {WIDTHS.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
          </label>
          <button type="button" onClick={reload}>
            Reload view
          </button>
          <a href="./gallery.html">Gallery</a>
          <a href="../../harness/index.html">Chat harness</a>
        </div>
      </div>
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <div style={{ width: width === "fill" ? "100%" : `${width}px`, minHeight: 0, borderRight: "1px solid #8885" }}>
          {mounted && <SettingsApp key={mounted.client.store.getState().locale + generation} client={mounted.client} />}
        </div>
        <ol style={{ flex: 1, margin: 0, padding: "8px 8px 8px 28px", overflow: "auto", fontFamily: "monospace" }}>
          {mounted?.host.log
            .slice(-60)
            .reverse()
            .map((entry, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: an append-only log
              <li key={index}>
                {entry.name} {JSON.stringify(entry.payload)}
                {entry.reply !== undefined ? ` → ${JSON.stringify(entry.reply).slice(0, 160)}` : " …"}
              </li>
            ))}
        </ol>
      </div>
    </div>
  );
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
}
