// Transcript benchmark (spike (a) re-measured with real rows, README §10 (a)): the real `<App/>` on an in-memory host,
// `rows` history rows from the fixtures (Markdown lists, tool cards), and a Markdown answer (code fences, a table,
// file links) streamed at `tps` tokens/s in one coalesced batch every 40 ms, the way the host flushes.
//
//   /src/webview/transcript/bench/bench.html?rows=2000&tps=100&flushes=150
//
// Each flush is timed from delivery to the end of the commit plus a forced layout (as in the spike). Then the view
// is scrolled to the very top and 500 older rows are prepended: the first visible row must not move.
// Results: `window.__bench` and the page. Not part of any bundle.

import "../../harness/vscode-default.css";
import "../../ui";
import type { UiDelta } from "@shared/protocol/delta";
import { assistantRow, longTranscript, readySnapshot, T0, textBlock, userRow } from "@shared/protocol/fixtures";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "../../chat/App";
import { applyTheme } from "../../harness/themes";
import { defaultInitPayload } from "../../platform/init";
import { MemoryHost } from "../../platform/memoryHost";
import { createPlatform } from "../../platform/platform";

const ANSWER =
  "## Token refresh flow\n\nThe client calls `refreshToken()` before each request. When the token is **close to expiry** it awaits `refresh()`:\n\n" +
  "1. Read the cached token with `getToken()`.\n2. Check `expiresAt` against `Date.now()`.\n3. Call the refresh endpoint and **store** the result.\n\n" +
  "```ts\nexport async function refreshToken(): Promise<string> {\n  const cached = getToken();\n  if (!isExpiring(cached)) return cached;\n  const t = await refresh(); // network\n  cache.set(t);\n  return t;\n}\n```\n\n" +
  "| Step | Cost |\n|---|---|\n| read cache | ~0 ms |\n| refresh | ~120 ms |\n\nSee src/auth.ts:38 and [the docs](https://example.com/auth) for details.\n\n";

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function run() {
  const params = new URLSearchParams(location.search);
  const totalRows = Number(params.get("rows") ?? 2000);
  const tps = Number(params.get("tps") ?? 100);
  const flushes = Number(params.get("flushes") ?? 150);
  const held = Math.min(500, Math.floor(totalRows / 4));
  const log = document.getElementById("log");
  const say = (line: string) => {
    if (log) log.textContent += `${line}\n`;
  };

  applyTheme("dark", document.documentElement, document.body);
  // `rows` rows are mounted; `held` older ones arrive later as a `rows.prepend`.
  const history = longTranscript(Math.ceil((totalRows + held) / 2)).slice(-(totalRows + held - 2));
  const sessionKey = "bench";
  const snapshot = readySnapshot(sessionKey, {
    rows: [
      ...history.slice(held),
      userRow("live-u", "Explain the token refresh flow in detail.", { ts: T0 }),
      assistantRow("live-a", [textBlock("", false)], { status: "streaming", ts: T0 }),
    ],
    page: { hasMoreBefore: held > 0, hiddenBefore: held },
    run: { phase: "generating", since: T0, startedAt: T0, ttftMs: 900, tokPerSec: tps, activeRowId: "live-a" },
  });

  const host = new MemoryHost();
  const platform = createPlatform({ host, init: defaultInitPayload(), observeTheme: false, persistDelayMs: 250 });
  const container = document.getElementById("root");
  if (!container) return;
  const root = createRoot(container);
  flushSync(() => root.render(<App platform={platform} />));
  platform.start();

  const longTasks: number[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longTasks.push(entry.duration);
  });
  try {
    observer.observe({ type: "longtask", buffered: false });
  } catch {
    // Chromium only.
  }

  const mount0 = performance.now();
  flushSync(() => host.emit({ type: "snapshot", snapshot }));
  const scroller = document.querySelector<HTMLElement>(".pia-transcript__scroller");
  void scroller?.scrollHeight;
  const mountMs = performance.now() - mount0;
  await nextFrame();
  await sleep(500);
  const report: Record<string, unknown> = {
    rows: snapshot.rows.length,
    tps,
    mountMs: Math.round(mountMs),
    domNodes: document.querySelectorAll("*").length,
    longTasksDuringMount: longTasks.length,
  };
  say(`mounted ${snapshot.rows.length} rows in ${report.mountMs} ms, ${report.domNodes} DOM nodes`);
  longTasks.length = 0;

  if (params.get("phases") === "1") {
    const { shikiPhases } = await import("./shikiPhases");
    report.shikiPhases = await shikiPhases();
    say(`shiki phases (ms): ${JSON.stringify(report.shikiPhases)}`);
  }

  // Stream: ≈4 characters per token, one batch per 40 ms.
  const perFlush = Math.max(1, Math.round((tps * 4 * 40) / 1000));
  // `code=0` streams the answer without its code fence (to tell highlighting cost from the rest).
  const answer = params.get("code") === "0" ? ANSWER.replace(/```ts[\s\S]*?```\n\n/, "") : ANSWER;
  const text = answer.repeat(Math.ceil((perFlush * flushes) / answer.length) + 1);
  let seq = snapshot.seq;
  let at = 0;
  const costs: number[] = [];
  for (let i = 0; i < flushes; i++) {
    const append = text.slice(at, at + perFlush);
    at += perFlush;
    const deltas: UiDelta[] = [{ t: "block.text", rowId: "live-a", index: 0, append }];
    const t0 = performance.now();
    flushSync(() => host.emit({ type: "deltas", sessionKey, from: seq, to: seq + 1, deltas }));
    void scroller?.scrollHeight;
    costs.push(performance.now() - t0);
    seq += 1;
    await sleep(Math.max(0, 40 - (performance.now() - t0)));
  }
  await sleep(300);
  report.flushP50 = +percentile(costs, 50).toFixed(2);
  report.flushP95 = +percentile(costs, 95).toFixed(2);
  report.flushMax = +Math.max(...costs).toFixed(2);
  report.longTasksDuringStream = longTasks.length;
  report.longestTask = longTasks.length ? Math.round(Math.max(...longTasks)) : 0;
  report.streamedChars = at;
  report.stuckToBottom = scroller
    ? Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight)
    : null;
  report.highlightedBlocks = document.querySelectorAll("pre[data-highlighted]").length;
  say(
    `flush at ${tps} tok/s (${perFlush} chars / 40 ms): p50 ${report.flushP50} ms, p95 ${report.flushP95} ms, max ${report.flushMax} ms; long tasks ${longTasks.length} (longest ${report.longestTask} ms)`,
  );
  say(
    `distance from bottom while following: ${report.stuckToBottom} px; highlighted code blocks: ${report.highlightedBlocks}`,
  );

  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  if (memory) report.heapMB = Math.round(memory.usedJSHeapSize / 1024 / 1024);

  // Prepend twice: at the very top (the case Chromium does not anchor, README §10 (a)), then 300 px from the top.
  const cases: Array<{ name: string; scrollTop: number; rows: typeof history; hasMore: boolean }> = [
    { name: "at top (0)", scrollTop: 0, rows: history.slice(held / 2, held), hasMore: true },
    { name: "near top (300px)", scrollTop: 300, rows: history.slice(0, held / 2), hasMore: false },
  ];
  const drifts: Record<string, Array<number | null>> = {};
  for (const c of held > 0 && scroller ? cases : []) {
    if (!scroller) break;
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    scroller.scrollTop = c.scrollTop;
    await nextFrame();
    await nextFrame();
    await sleep(1100);
    const top = scroller.getBoundingClientRect().top;
    const visible = [...scroller.querySelectorAll<HTMLElement>("article[data-row-id]")].find(
      (el) => el.getBoundingClientRect().bottom > top + 1 && el.dataset.kind !== "user",
    );
    const before = visible ? visible.getBoundingClientRect().top - top : null;
    flushSync(() =>
      host.emit({
        type: "deltas",
        sessionKey,
        from: seq,
        to: seq + 1,
        deltas: [
          {
            t: "rows.prepend",
            rows: c.rows,
            page: { hasMoreBefore: c.hasMore, hiddenBefore: c.hasMore ? held / 2 : 0 },
          },
        ],
      }),
    );
    seq += 1;
    const offsetNow = () =>
      visible && before !== null
        ? Math.round(visible.getBoundingClientRect().top - scroller.getBoundingClientRect().top - before)
        : null;
    const series = [offsetNow()];
    for (let i = 0; i < 8; i++) {
      await nextFrame();
      series.push(offsetNow());
    }
    drifts[c.name] = series;
    say(`prepend ${c.rows.length} rows ${c.name}: drift by frame ${series.join(", ")} px`);
  }
  report.prependDriftByFrame = drifts;
  report.prependAtTopDrift = drifts["at top (0)"]?.at(-1) ?? null;
  report.prependNearTopDrift = drifts["near top (300px)"]?.at(-1) ?? null;

  observer.disconnect();
  report.ok =
    Number(report.flushP95) <= 8 &&
    report.longTasksDuringStream === 0 &&
    Math.abs(Number(report.prependAtTopDrift ?? 0)) <= 2;
  (window as unknown as { __bench?: unknown }).__bench = report;
  say(`done: ${report.ok ? "within budget" : "see numbers"}`);
}

void run();
