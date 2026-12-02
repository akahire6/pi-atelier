// Spike results: shown on the page and exposed as `window.__spike` for the Playwright runner.

export type SpikeReport = Record<string, unknown> & { spike: string; ok: boolean };

export function setReport(report: SpikeReport): void {
  (window as unknown as { __spike?: SpikeReport }).__spike = report;
  document.body.dataset.spikeDone = "1";
  console.info(`[spike] ${JSON.stringify(report)}`);
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}
