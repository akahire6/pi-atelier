// Settings gallery (development tool): every settings fixture side by side, frozen, for visual review and for axe /
// screenshot tests. Each cell is `[data-gallery-entry="<id>"]`, like the chat gallery's.
//   ?theme=dark|light|hcDark|hcLight|all&locale=en|ja|pseudo&width=720&filter=<text>

import "../../harness/vscode-default.css";
import "../../ui";
import "../../harness/harness.css";
import type { ThemeKind } from "@shared/protocol/messages";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, THEMES } from "../../harness/themes";
import { SettingsApp } from "../App";
import { createSettingsClient } from "../client";
import { SETTINGS_FIXTURES, type SettingsFixture } from "../fixtures";
import { MemorySettingsHost } from "../host";
import { applyLocale, type Locale, readQuery, THEME_KINDS, writeQuery } from "./shared";

type ThemeChoice = ThemeKind | "all";

function Cell({
  fixture,
  theme,
  scoped,
  width,
}: {
  fixture: SettingsFixture;
  theme: ThemeKind;
  scoped: boolean;
  width: number;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const client = useMemo(() => {
    const host = new MemorySettingsHost();
    host.setState({ v: 1, tab: fixture.tab, drafts: fixture.drafts ?? { models: {}, mcp: {} } });
    const created = createSettingsClient({ host, autoDismiss: false, theme });
    created.start();
    const snapshot = fixture.snapshot();
    if (snapshot) host.emit({ type: "snapshot", snapshot });
    return created;
  }, [fixture, theme]);
  useEffect(() => () => client.dispose(), [client]);
  useEffect(() => {
    if (scoped && frame.current) applyTheme(theme, frame.current, null);
  }, [scoped, theme]);
  return (
    <section className="gx-cell" data-gallery-entry={fixture.id} data-theme-kind={theme} style={{ width }}>
      <h2>{fixture.title}</h2>
      <p>
        {fixture.id}
        {scoped ? ` · ${THEMES[theme].label}` : ""}
      </p>
      <div className="gx-frame" ref={frame} style={{ height: 760 }}>
        <SettingsApp client={client} />
      </div>
    </section>
  );
}

function Gallery() {
  const [theme, setTheme] = useState<ThemeChoice>(readQuery("theme", [...THEME_KINDS, "all"] as const, "dark"));
  const [locale, setLocale] = useState<Locale>(readQuery("locale", ["en", "ja", "pseudo"] as const, "en"));
  const [width, setWidth] = useState(Number(readQuery("width", ["420", "720", "1100"] as const, "720")));
  const [filter, setFilter] = useState(new URLSearchParams(location.search).get("filter") ?? "");
  applyLocale(locale);

  useEffect(() => {
    applyTheme(theme === "all" ? "dark" : theme, document.documentElement, document.body);
    writeQuery({ theme, locale, width: String(width), filter });
  }, [theme, locale, width, filter]);

  const themes: ThemeKind[] = theme === "all" ? [...THEME_KINDS] : [theme];
  const fixtures = SETTINGS_FIXTURES.filter(
    (f) => !filter || f.id.includes(filter) || f.title.toLowerCase().includes(filter.toLowerCase()),
  );
  return (
    <div className="gx">
      <div className="gx-controls">
        <strong>Settings gallery ({fixtures.length * themes.length})</strong>
        <label>
          Theme{" "}
          <select value={theme} onChange={(e) => setTheme(e.target.value as ThemeChoice)}>
            {THEME_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {THEMES[kind].label}
              </option>
            ))}
            <option value="all">All four (scoped variables)</option>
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
          <select value={width} onChange={(e) => setWidth(Number(e.target.value))}>
            {[420, 720, 1100].map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
        </label>
        <label>
          Filter <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="id or title" />
        </label>
        <a href="./index.html">Settings harness</a>
      </div>
      <div className="gx-grid">
        {fixtures.flatMap((fixture) =>
          themes.map((kind) => (
            <Cell
              key={`${fixture.id}|${kind}|${locale}|${width}`}
              fixture={fixture}
              theme={kind}
              scoped={theme === "all"}
              width={width}
            />
          )),
        )}
      </div>
    </div>
  );
}

const container = document.getElementById("root");
if (container) createRoot(container).render(<Gallery />);
