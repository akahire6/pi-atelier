// The state gallery: every scenario's final state (and selected moments) side by side, frozen in time, for visual
// review and for the axe / screenshot tests (each cell is `[data-gallery-entry="<id>"]`).

import type { ThemeKind } from "@shared/protocol/messages";
import { useEffect, useRef, useState } from "react";
import { App } from "../chat/App";
import type { GalleryEntry } from "./gallery";
import type { HarnessLocale } from "./l10n";
import { type Mounted, mountHarness } from "./mount";
import { getSource } from "./sources";
import { applyTheme, THEMES } from "./themes";

const modules = import.meta.glob<{ galleryEntries?: GalleryEntry[] }>("../*/gallery.entries.ts", { eager: true });

function allEntries(): GalleryEntry[] {
  const seen = new Set<string>();
  const out: GalleryEntry[] = [];
  for (const [path, module] of Object.entries(modules)) {
    for (const entry of module.galleryEntries ?? []) {
      if (seen.has(entry.id)) {
        console.warn(`[gallery] duplicate entry id ${entry.id} in ${path}`);
        continue;
      }
      seen.add(entry.id);
      out.push(entry);
    }
  }
  return out;
}

type ThemeChoice = ThemeKind | "all";

interface CellProps {
  entry: GalleryEntry;
  theme: ThemeKind;
  scoped: boolean;
  locale: HarnessLocale;
  width: number;
  height: number;
}

function GalleryCell({ entry, theme, scoped, locale, width, height }: CellProps) {
  const frame = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState<Mounted | null>(null);

  useEffect(() => {
    const source = getSource(entry.scenario);
    const end = source.build().steps.at(-1)?.at ?? 0;
    const next = mountHarness({
      source,
      locale,
      location: entry.location ?? (width >= 600 ? "editor" : "sidebar"),
      theme,
      os: "mac",
      config: entry.config ?? {},
      host: { autoplay: false, startAt: entry.at ?? end, latencyMs: 0, tokPerSec: 0 },
      observeTheme: false,
      ...(entry.incognito ? { incognito: true } : {}),
    });
    if (entry.expanded || entry.draft) {
      for (const [key, open] of Object.entries(entry.expanded ?? {})) next.platform.local.setExpanded(key, open);
      if (entry.draft) next.platform.local.setDraft(entry.draft);
    }
    setMounted(next);
    return () => next.dispose();
  }, [entry, theme, locale, width]);

  useEffect(() => {
    mounted?.platform.start();
  }, [mounted]);

  useEffect(() => {
    if (scoped && frame.current) applyTheme(theme, frame.current, null);
  }, [scoped, theme]);

  return (
    <section
      className="gx-cell"
      data-gallery-entry={entry.id}
      data-theme-kind={theme}
      style={{ width: entry.width ?? width }}
    >
      <h2>{entry.title ?? getSource(entry.scenario).title}</h2>
      <p>
        {entry.id}
        {entry.at !== undefined ? ` · t=${entry.at} ms` : " · final"}
        {scoped ? ` · ${THEMES[theme].label}` : ""}
      </p>
      <div className="gx-frame" ref={frame} style={{ height: entry.height ?? height }}>
        {mounted && <App platform={mounted.platform} />}
      </div>
    </section>
  );
}

export function GalleryApp() {
  const params = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<ThemeChoice>((params.get("theme") as ThemeChoice | null) ?? "dark");
  const [locale, setLocale] = useState<HarnessLocale>((params.get("locale") as HarnessLocale | null) ?? "en");
  const [width, setWidth] = useState(Number(params.get("width") ?? 420));
  const [height, setHeight] = useState(Number(params.get("height") ?? 640));
  const [filter, setFilter] = useState(params.get("filter") ?? "");
  const [intermediate, setIntermediate] = useState(params.get("all") === "1");

  useEffect(() => {
    applyTheme(theme === "all" ? "dark" : theme, document.documentElement, document.body);
    const q = new URLSearchParams({ theme, locale, width: String(width), height: String(height), filter });
    if (intermediate) q.set("all", "1");
    history.replaceState(null, "", `${location.pathname}?${q.toString()}`);
  }, [theme, locale, width, height, filter, intermediate]);

  const entries = allEntries().filter(
    (entry) =>
      (intermediate || !entry.intermediate) &&
      (!filter || entry.id.includes(filter) || (entry.title ?? "").toLowerCase().includes(filter.toLowerCase())),
  );
  const themes: ThemeKind[] = theme === "all" ? ["dark", "light", "hcDark", "hcLight"] : [theme];

  return (
    <div className="gx">
      <div className="gx-controls">
        <strong>Gallery ({entries.length * themes.length})</strong>
        <label>
          Theme{" "}
          <select value={theme} onChange={(e) => setTheme(e.target.value as ThemeChoice)}>
            {Object.entries(THEMES).map(([kind, t]) => (
              <option key={kind} value={kind}>
                {t.label}
              </option>
            ))}
            <option value="all">All four (scoped variables)</option>
          </select>
        </label>
        <label>
          Locale{" "}
          <select value={locale} onChange={(e) => setLocale(e.target.value as HarnessLocale)}>
            <option value="en">en</option>
            <option value="ja">ja</option>
            <option value="pseudo">pseudo</option>
          </select>
        </label>
        <label>
          Width{" "}
          <select value={width} onChange={(e) => setWidth(Number(e.target.value))}>
            {[280, 420, 600, 900].map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
        </label>
        <label>
          Height{" "}
          <select value={height} onChange={(e) => setHeight(Number(e.target.value))}>
            {[480, 640, 800].map((h) => (
              <option key={h} value={h}>
                {h}px
              </option>
            ))}
          </select>
        </label>
        <label>
          <input type="checkbox" checked={intermediate} onChange={(e) => setIntermediate(e.target.checked)} />{" "}
          Intermediate states
        </label>
        <label>
          Filter <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="id or title" />
        </label>
        <a href="./index.html">Harness</a>
      </div>
      <div className="gx-grid">
        {entries.flatMap((entry) =>
          themes.map((kind) => (
            <GalleryCell
              key={`${entry.id}|${kind}|${locale}`}
              entry={entry}
              theme={kind}
              scoped={theme === "all"}
              locale={locale}
              width={width}
              height={height}
            />
          )),
        )}
      </div>
    </div>
  );
}
