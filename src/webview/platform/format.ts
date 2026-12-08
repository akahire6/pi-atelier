// Locale-aware number, size and time formatting with `Intl` (design §13: dates and numbers use `Intl` with
// `init.locale`). These produce data-like text ("18.4K", "1.2 s", "14 kB") and need no translation strings.
// In components use `useFormat()` from ./react, which binds the current locale.

const cache = new Map<string, Intl.NumberFormat>();

function numberFormat(locale: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = cache.get(key);
  if (!format) {
    try {
      format = new Intl.NumberFormat(locale, options);
    } catch {
      format = new Intl.NumberFormat("en", options);
    }
    cache.set(key, format);
  }
  return format;
}

/** Integer with grouping: `1,480`. */
export function formatInteger(value: number, locale: string): string {
  return numberFormat(locale, { maximumFractionDigits: 0 }).format(value);
}

/** Token counts the way the footer and tool cards show them: `980`, `2.1K`, `18.4K`, `1.2M`. */
export function formatTokens(value: number, locale: string): string {
  const abs = Math.abs(value);
  if (abs < 1000) return formatInteger(value, locale);
  const oneDecimal = numberFormat(locale, { maximumFractionDigits: 1, minimumFractionDigits: 0 });
  if (abs < 1_000_000) return `${oneDecimal.format(value / 1000)}K`;
  return `${oneDecimal.format(value / 1_000_000)}M`;
}

/** Byte sizes: `512 B`, `14 kB`, `1.2 MB` (unit names from `Intl`). */
export function formatBytes(value: number, locale: string): string {
  if (value < 1024) return numberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "narrow" }).format(value);
  if (value < 1024 * 1024) {
    return numberFormat(locale, {
      style: "unit",
      unit: "kilobyte",
      unitDisplay: "short",
      maximumFractionDigits: value < 10 * 1024 ? 1 : 0,
    }).format(value / 1024);
  }
  return numberFormat(locale, {
    style: "unit",
    unit: "megabyte",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(value / (1024 * 1024));
}

/**
 * Durations: `0.1s`, `8s`, `1m 12s` (narrow units from `Intl`, so Japanese gets `8秒`).
 * Below ten seconds one decimal is kept unless `whole` is set (elapsed timers tick in whole seconds).
 */
export function formatDuration(ms: number, locale: string, options: { whole?: boolean } = {}): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) {
    const decimals = !options.whole && seconds < 10 ? 1 : 0;
    return numberFormat(locale, {
      style: "unit",
      unit: "second",
      unitDisplay: "narrow",
      maximumFractionDigits: decimals,
      minimumFractionDigits: decimals,
    }).format(decimals ? seconds : Math.floor(seconds));
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  const m = numberFormat(locale, { style: "unit", unit: "minute", unitDisplay: "narrow" }).format(minutes);
  const s = numberFormat(locale, { style: "unit", unit: "second", unitDisplay: "narrow" }).format(rest);
  return `${m} ${s}`;
}

/**
 * A message timestamp: the clock time today (`14:02`), with the date on earlier days (`Dec 7, 14:02`, `12月7日 14:02`)
 * and the year when it is not this year. `now` decides what "today" is.
 */
export function formatTime(epochMs: number, locale: string, now: number = Date.now()): string {
  const when = new Date(epochMs);
  const today = new Date(now);
  const sameYear = when.getFullYear() === today.getFullYear();
  const sameDay = sameYear && when.getMonth() === today.getMonth() && when.getDate() === today.getDate();
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : sameYear
      ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
      : { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
  try {
    return new Intl.DateTimeFormat(locale, options).format(epochMs);
  } catch {
    return new Intl.DateTimeFormat("en", options).format(epochMs);
  }
}

/** A percentage: `57%`. */
export function formatPercent(value: number, locale: string): string {
  return numberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value / 100);
}

export interface Formatters {
  integer(value: number): string;
  tokens(value: number): string;
  bytes(value: number): string;
  duration(ms: number, options?: { whole?: boolean }): string;
  /** A timestamp, with its date unless it is from the day of `now` (default: the current time). */
  time(epochMs: number, now?: number): string;
  percent(value: number): string;
}

export function formattersFor(locale: string): Formatters {
  return {
    integer: (value) => formatInteger(value, locale),
    tokens: (value) => formatTokens(value, locale),
    bytes: (value) => formatBytes(value, locale),
    duration: (ms, options) => formatDuration(ms, locale, options),
    time: (epochMs, now) => formatTime(epochMs, locale, now),
    percent: (value) => formatPercent(value, locale),
  };
}
