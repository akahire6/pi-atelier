// Spike (design §22.1): turn-based rendering of a 2000-row transcript with `content-visibility: auto`, a sticky
// pinned prompt per turn, follow-the-bottom while streaming, and native scroll anchoring on `rows.prepend`.
//
// It is deliberately NOT the real MessageList (lane 5): rows are plain text, so it measures the strategy
// (DOM size, layout, anchoring), not Markdown or Shiki. Results go to the page and to `window.__spike`.
//
// URL parameters: rows (default 2000), tps (tokens/s, default 100), cv=0 (disable content-visibility),
// auto=1 (run the scripted measurement and stop).

import { longTranscript } from "@shared/protocol/fixtures";
import type { RowVM } from "@shared/protocol/viewmodel";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { percentile, type SpikeReport, setReport } from "./report";

const STREAM = "The refresh path reads the cached token, checks the expiry and awaits refresh() when needed. ";

function rowText(row: RowVM): string {
  switch (row.kind) {
    case "user":
      return row.text;
    case "assistant":
      return row.blocks
        .map((block) =>
          block.kind === "text" || block.kind === "thinking"
            ? block.text
            : block.kind === "tool"
              ? `▸ ${block.call.name} ${block.call.title}`
              : "[image]",
        )
        .join("\n");
    default:
      return row.kind;
  }
}

const RowView = memo(function RowView({ row }: { row: RowVM }) {
  if (row.kind === "user") {
    return (
      <div className="sp-user" data-row={row.id}>
        {row.text}
      </div>
    );
  }
  return (
    <div className="sp-assistant" data-row={row.id}>
      {rowText(row)}
    </div>
  );
});

function sameRows(a: { rows: RowVM[] }, b: { rows: RowVM[] }): boolean {
  return a.rows.length === b.rows.length && a.rows.every((row, i) => row === b.rows[i]);
}

const Turn = memo(function Turn({ rows }: { rows: RowVM[] }) {
  return (
    <section className="sp-turn">
      {rows.map((row) => (
        <RowView key={row.id} row={row} />
      ))}
    </section>
  );
}, sameRows);

function toTurns(rows: RowVM[]): RowVM[][] {
  const turns: RowVM[][] = [];
  for (const row of rows) {
    if (row.kind === "user" || turns.length === 0) turns.push([row]);
    else turns[turns.length - 1]?.push(row);
  }
  return turns;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const frames = async (n: number) => {
  for (let i = 0; i < n; i++) await nextFrame();
};

function rowOffset(scroller: HTMLElement, rowId: string): number | null {
  const el = scroller.querySelector(`[data-row="${rowId}"]`);
  if (!el) return null;
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function firstVisibleRow(scroller: HTMLElement): { id: string; offset: number } | null {
  const top = scroller.getBoundingClientRect().top;
  for (const el of scroller.querySelectorAll<HTMLElement>("[data-row]")) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom > top + 1 && !el.classList.contains("sp-user"))
      return { id: el.dataset.row ?? "", offset: rect.top - top };
  }
  return null;
}

export function ScrollSpike() {
  const params = new URLSearchParams(location.search);
  const totalRows = Number(params.get("rows") ?? 2000);
  const tps = Number(params.get("tps") ?? 100);
  const cv = params.get("cv") !== "0";
  const auto = params.get("auto") === "1";

  const all = useRef<RowVM[]>([]);
  if (all.current.length === 0) {
    const history = longTranscript(Math.ceil(totalRows / 2)).slice(-(totalRows - 2));
    all.current = [
      ...history,
      {
        kind: "user",
        id: "live-u",
        text: "Explain the refresh flow (streaming turn).",
        sentText: "",
        attachments: [],
        via: "prompt",
      },
      { kind: "assistant", id: "live-a", blocks: [{ kind: "text", text: "", done: false }], status: "streaming" },
    ];
  }
  const [rows, setRows] = useState<RowVM[]>(() => all.current);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const programmatic = useRef(false);
  const [log, setLog] = useState<string[]>([]);
  const mountStart = useRef(performance.now());
  const mountMs = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (mountMs.current !== null || !scroller.current) return;
    void scroller.current.scrollHeight;
    mountMs.current = performance.now() - mountStart.current;
    programmatic.current = true;
    scroller.current.scrollTop = scroller.current.scrollHeight;
  });

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    if (programmatic.current) {
      programmatic.current = false;
      return;
    }
    following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per page load
  useEffect(() => {
    let cancelled = false;
    const say = (line: string) => setLog((l) => [...l, line]);
    const longTasks: number[] = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(entry.duration);
    });
    try {
      observer.observe({ type: "longtask", buffered: false });
    } catch {
      // longtask is Chromium-only.
    }

    const flush = (chars: number): number => {
      const t0 = performance.now();
      flushSync(() =>
        setRows((current) => {
          const next = current.slice();
          const last = next[next.length - 1];
          if (last?.kind === "assistant" && last.blocks[0]?.kind === "text") {
            const block = last.blocks[0];
            next[next.length - 1] = {
              ...last,
              blocks: [{ ...block, text: block.text + STREAM.repeat(1 + chars / 40).slice(0, chars) }],
            };
          }
          return next;
        }),
      );
      const el = scroller.current;
      if (el) {
        void el.scrollHeight; // force style + layout inside the measurement
        if (following.current) {
          programmatic.current = true;
          el.scrollTop = el.scrollHeight;
        }
      }
      return performance.now() - t0;
    };

    const run = async () => {
      await frames(3);
      const el = scroller.current;
      if (!el) return;
      const report: SpikeReport = {
        spike: "scroll",
        ok: true,
        rows: rows.length,
        contentVisibility: cv,
        mountMs: Math.round(mountMs.current ?? -1),
        domNodes: el.querySelectorAll("*").length,
      };
      say(
        `mounted ${rows.length} rows in ${report.mountMs} ms (${report.domNodes} nodes, content-visibility ${cv ? "on" : "off"})`,
      );

      // 1) Streaming at `tps` tokens/s, one flush per 40 ms (≈4 chars per token), 150 flushes (6 s).
      const perFlush = Math.max(1, Math.round((tps * 4 * 40) / 1000));
      const costs: number[] = [];
      for (let i = 0; i < 150 && !cancelled; i++) {
        costs.push(flush(perFlush));
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      report.flushP50 = +percentile(costs, 50).toFixed(2);
      report.flushP95 = +percentile(costs, 95).toFixed(2);
      report.flushMax = +Math.max(...costs).toFixed(2);
      report.longTasksDuringStream = longTasks.length;
      say(
        `flush at ${tps} tok/s: p50 ${report.flushP50} ms, p95 ${report.flushP95} ms, max ${report.flushMax} ms, long tasks ${longTasks.length}`,
      );

      // 2) Sticky pinned prompt: make the live answer several viewports tall; while following the bottom its
      //    prompt must stay pinned at the top of the scroller.
      for (let i = 0; i < 40; i++) flush(400);
      await frames(2);
      const pinned = rowOffset(el, "live-u");
      report.stickyOffset = pinned === null ? null : Math.round(pinned);
      report.stuckToBottom = Math.round(el.scrollHeight - el.scrollTop - el.clientHeight);
      say(
        `sticky prompt offset from top: ${report.stickyOffset} px; distance from bottom while following: ${report.stuckToBottom} px`,
      );

      const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      if (memory) report.heapMB = Math.round(memory.usedJSHeapSize / 1024 / 1024);

      // 3) Prepend anchoring: keep the last 500 rows, scroll into the middle, prepend 500 older rows, measure drift.
      const anchorCases: Array<{ name: string; scrollTop: (el: HTMLElement) => number }> = [
        { name: "middle", scrollTop: (s) => s.scrollHeight / 2 },
        { name: "near top (300px)", scrollTop: () => 300 },
        { name: "at top (0)", scrollTop: () => 0 },
      ];
      const drifts: Record<string, number | null> = {};
      for (const c of anchorCases) {
        following.current = false;
        flushSync(() => setRows(all.current.slice(-500)));
        await frames(2);
        programmatic.current = true;
        el.scrollTop = c.scrollTop(el);
        await frames(3);
        const before = firstVisibleRow(el);
        flushSync(() => setRows(all.current.slice(-1000)));
        await frames(3);
        const after = before ? rowOffset(el, before.id) : null;
        drifts[c.name] = before && after !== null ? Math.round(after - before.offset) : null;
        say(`prepend 500 rows, anchor ${c.name}: drift ${drifts[c.name]} px`);
      }
      report.prependDrift = drifts;

      // 4) Jump to a far row (scrollToRow / restoring the anchor): rows in between are estimated sizes.
      flushSync(() => setRows(all.current));
      await frames(2);
      const target = all.current[200]?.id ?? "";
      el.querySelector(`[data-row="${target}"]`)?.scrollIntoView({ block: "start" });
      await frames(1);
      const jump1 = rowOffset(el, target);
      await frames(5);
      const jump2 = rowOffset(el, target);
      report.jumpOffsetAfter1Frame = jump1 === null ? null : Math.round(jump1);
      report.jumpOffsetAfter6Frames = jump2 === null ? null : Math.round(jump2);
      say(
        `scrollIntoView(row 200): offset ${report.jumpOffsetAfter1Frame} px after 1 frame, ${report.jumpOffsetAfter6Frames} px after 6`,
      );

      report.ok =
        (report.flushP95 as number) <= 8 &&
        Math.abs(Number(report.stickyOffset ?? 999)) <= 1 &&
        report.longTasksDuringStream === 0 &&
        Math.abs(Number(drifts.middle ?? 999)) <= 2 &&
        Math.abs(Number(drifts["near top (300px)"] ?? 999)) <= 2;
      observer.disconnect();
      setReport(report);
      say(`done: ${report.ok ? "within budget" : "see numbers"}`);
    };

    if (auto) void run();
    else {
      // Manual mode: just stream forever.
      const timer = setInterval(() => flush(Math.max(1, Math.round((tps * 4 * 40) / 1000))), 40);
      return () => {
        clearInterval(timer);
        observer.disconnect();
      };
    }
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, []);

  return (
    <div className="sp-scroll-page">
      <div className="sp-log">
        {log.map((line) => (
          <div key={line}>{line}</div>
        ))}
      </div>
      <div ref={scroller} className={cv ? "sp-scroller sp-cv" : "sp-scroller"} onScroll={onScroll}>
        {toTurns(rows).map((turn) => (
          <Turn key={turn[0]?.id} rows={turn} />
        ))}
      </div>
    </div>
  );
}
