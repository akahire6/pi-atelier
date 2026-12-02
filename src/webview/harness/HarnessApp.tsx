// The development harness: the real <App/> on a mock host that replays fixture scenarios.
// Harness chrome is a developer tool and is deliberately not localized.

import { useEffect, useState, useSyncExternalStore } from "react";
import { App } from "../chat/App";
import { type Mounted, mountHarness } from "./mount";
import type { IntentLogEntry, ScenarioHost } from "./ScenarioHost";
import { type HarnessSettings, type PanelWidth, readSettings, sessionStorageFor, writeSettings } from "./settings";
import { getSource, SOURCES } from "./sources";
import { applyTheme, THEMES } from "./themes";

const WIDTHS: Record<PanelWidth, string> = {
  "280": "280px (narrow sidebar)",
  "420": "420px (sidebar)",
  "900": "900px (editor tab)",
  fill: "fill (wide editor)",
};

function usePlayer(host: ScenarioHost) {
  return useSyncExternalStore(host.subscribe, host.getPlayerState);
}

function Stage({ mounted }: { mounted: Mounted }) {
  useEffect(() => {
    // Post `ready` after the App rendered its skeleton, as main.tsx does.
    mounted.platform.start();
  }, [mounted]);
  return <App platform={mounted.platform} />;
}

function IntentLog({ host }: { host: ScenarioHost }) {
  usePlayer(host);
  const [filter, setFilter] = useState("");
  const entries = host.intentLog
    .filter((entry) => !filter || entry.intent.kind.includes(filter))
    .slice(-150)
    .reverse();
  return (
    <aside className="hx-log" aria-label="Intent log">
      <div className="hx-log__head">
        <strong>Intents ({host.intentLog.length})</strong>
        <input placeholder="filter kind" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button
          type="button"
          onClick={() => {
            host.intentLog.length = 0;
            setFilter("");
          }}
        >
          Clear
        </button>
      </div>
      <ol className="hx-log__list">
        {entries.map((entry: IntentLogEntry) => {
          const { kind, ...rest } = entry.intent;
          return (
            <li key={entry.id}>
              <div>
                <span className="hx-log__kind">{kind}</span>
                {entry.reqId && <span className="hx-log__req"> #{entry.reqId}</span>}
                <span className="hx-log__time"> {new Date(entry.at).toLocaleTimeString()}</span>
              </div>
              {Object.keys(rest).length > 0 && <pre>{JSON.stringify(rest, null, 1).slice(0, 600)}</pre>}
              {entry.reply && (
                <pre className={entry.reply.ok ? "hx-log__ok" : "hx-log__err"}>
                  {entry.reply.ok
                    ? `→ ${JSON.stringify(entry.reply.data)?.slice(0, 300)}`
                    : `→ error ${entry.reply.code}`}
                </pre>
              )}
            </li>
          );
        })}
      </ol>
    </aside>
  );
}

function Toolbar({
  settings,
  update,
  host,
  remount,
}: {
  settings: HarnessSettings;
  update: (patch: Partial<HarnessSettings>) => void;
  host: ScenarioHost;
  remount: () => void;
}) {
  const player = usePlayer(host);
  const source = getSource(settings.scenario);
  return (
    <header className="hx-toolbar">
      <div className="hx-row">
        <label>
          Scenario{" "}
          <select value={settings.scenario} onChange={(e) => update({ scenario: e.target.value })}>
            {SOURCES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => (player.playing ? host.pause() : host.play())}>
          {player.playing ? "Pause" : "Play"}
        </button>
        <button type="button" onClick={() => host.step()} disabled={player.stepIndex >= player.stepCount}>
          Step
        </button>
        <button type="button" onClick={() => host.restart()}>
          Restart
        </button>
        <button type="button" onClick={remount} title="New webview: tests restore from setState">
          Reload view
        </button>
        <label>
          Speed{" "}
          <select value={settings.speed} onChange={(e) => update({ speed: Number(e.target.value) })}>
            {[0.25, 0.5, 1, 2, 4, 10].map((v) => (
              <option key={v} value={v}>
                {v}×
              </option>
            ))}
          </select>
        </label>
        <label className="hx-slider">
          tok/s{" "}
          <input
            type="range"
            min={5}
            max={200}
            step={5}
            value={settings.tokPerSec}
            onChange={(e) => update({ tokPerSec: Number(e.target.value) })}
          />
          <output>{settings.tokPerSec}</output>
        </label>
      </div>
      <div className="hx-row">
        <label>
          Theme{" "}
          <select
            value={settings.theme}
            onChange={(e) => update({ theme: e.target.value as HarnessSettings["theme"] })}
          >
            {Object.entries(THEMES).map(([kind, theme]) => (
              <option key={kind} value={kind}>
                {theme.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Locale{" "}
          <select
            value={settings.locale}
            onChange={(e) => update({ locale: e.target.value as HarnessSettings["locale"] })}
          >
            <option value="en">en</option>
            <option value="ja">ja (test bundle)</option>
            <option value="pseudo">pseudo (find hard-coded text)</option>
          </select>
        </label>
        <label>
          Width{" "}
          <select value={settings.width} onChange={(e) => update({ width: e.target.value as PanelWidth })}>
            {Object.entries(WIDTHS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Location{" "}
          <select
            value={settings.location}
            onChange={(e) => update({ location: e.target.value as HarnessSettings["location"] })}
          >
            <option value="sidebar">sidebar</option>
            <option value="editor">editor tab</option>
          </select>
        </label>
        <label>
          OS{" "}
          <select value={settings.os} onChange={(e) => update({ os: e.target.value as HarnessSettings["os"] })}>
            <option value="mac">mac</option>
            <option value="windows">windows</option>
            <option value="linux">linux</option>
          </select>
        </label>
        <label>
          Density{" "}
          <select
            value={settings.density}
            onChange={(e) => update({ density: e.target.value as HarnessSettings["density"] })}
          >
            <option value="focus">focus</option>
            <option value="standard">standard</option>
            <option value="verbose">verbose</option>
          </select>
        </label>
      </div>
      <div className="hx-row hx-row--small">
        <span>Faults:</span>
        <button type="button" onClick={() => host.dropNextBatch()} disabled={player.dropNext}>
          Drop next batch (gap)
        </button>
        <button type="button" onClick={() => host.sendBadDelta()}>
          Bad delta (issue)
        </button>
        <button type="button" onClick={() => host.resendSnapshot()}>
          Resend snapshot
        </button>
        <span>UI actions:</span>
        <button type="button" onClick={() => host.sendUiAction({ t: "focusInput" })}>
          focusInput
        </button>
        <button type="button" onClick={() => host.sendUiAction({ t: "setDraft", text: "Text set by a Pi extension" })}>
          setDraft
        </button>
        <button type="button" onClick={() => host.sendUiAction({ t: "insertText", text: "@src/auth.ts#L10-L20" })}>
          insertText
        </button>
        <button
          type="button"
          onClick={() =>
            host.sendUiAction({ t: "toast", toast: { level: "warning", code: "extNotify", text: "lint: 3 warnings" } })
          }
        >
          toast
        </button>
        <button type="button" onClick={() => host.sendUiAction({ t: "cycleDensity" })}>
          cycleDensity
        </button>
        <a href="./gallery.html">Gallery</a>
        <a href="./spikes.html">Spikes</a>
      </div>
      <div className="hx-status">
        <span>
          {(player.elapsed / 1000).toFixed(1)}s / {(player.duration / 1000).toFixed(1)}s · step {player.stepIndex}/
          {player.stepCount} · seq {player.seq} · batches {player.batches} · resyncs {player.resyncs}
        </span>
        <span className="hx-desc">{source.description}</span>
      </div>
    </header>
  );
}

let mountCounter = 0;

export function HarnessApp() {
  const [settings, setSettings] = useState(readSettings);
  const [nonce, setNonce] = useState(0);
  const update = (patch: Partial<HarnessSettings>) => setSettings((s) => ({ ...s, ...patch }));

  useEffect(() => writeSettings(settings), [settings]);
  useEffect(() => applyTheme(settings.theme, document.documentElement, document.body), [settings.theme]);

  // A new mock host + platform when something baked into the init payload changes (like reopening the view).
  // Created in an effect (not useMemo) so StrictMode's mount / unmount / mount disposes the first pair cleanly.
  const [mounted, setMounted] = useState<(Mounted & { id: number }) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: live settings (speed, tok/s, density, theme) are applied below without remounting
  useEffect(() => {
    const next = mountHarness({
      source: getSource(settings.scenario),
      locale: settings.locale,
      location: settings.location,
      theme: settings.theme,
      os: settings.os,
      config: { density: settings.density },
      host: {
        autoplay: settings.autoplay,
        speed: settings.speed,
        tokPerSec: settings.tokPerSec,
        storage: sessionStorageFor(settings.scenario),
      },
    });
    setMounted({ ...next, id: ++mountCounter });
    return () => next.dispose();
  }, [settings.scenario, settings.locale, settings.location, settings.os, nonce]);

  if (!mounted) return null;
  return <Harness settings={settings} update={update} mounted={mounted} remount={() => setNonce((n) => n + 1)} />;
}

function Harness({
  settings,
  update,
  mounted,
  remount,
}: {
  settings: HarnessSettings;
  update: (patch: Partial<HarnessSettings>) => void;
  mounted: Mounted & { id: number };
  remount: () => void;
}) {
  useEffect(() => mounted.host.setSpeed(settings.speed), [mounted, settings.speed]);
  useEffect(() => mounted.host.setTokPerSec(settings.tokPerSec), [mounted, settings.tokPerSec]);
  useEffect(() => {
    if (mounted.platform.store.getState().config.density !== settings.density) {
      mounted.host.setConfig({ density: settings.density });
    }
  }, [mounted, settings.density]);

  const width = settings.width === "fill" ? "100%" : `${settings.width}px`;
  return (
    <div className="hx">
      <Toolbar settings={settings} update={update} host={mounted.host} remount={remount} />
      <div className="hx-body">
        <div className="hx-stage">
          <div className="hx-panel" style={{ width }} data-testid="webview">
            <Stage key={mounted.id} mounted={mounted} />
          </div>
        </div>
        <IntentLog host={mounted.host} />
      </div>
    </div>
  );
}
