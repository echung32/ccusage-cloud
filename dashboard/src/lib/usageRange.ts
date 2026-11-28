/**
 * The Usage page's range control: range keys → `/api/usage` bounds, plus the client-side period
 * work the API leaves to the dashboard (it returns a sparse series): zero-filled period lists and
 * weekly folding for long all-time spans (spec §7).
 */

export type RangeKey = "24h" | "7d" | "30d" | "90d" | "all";

/** One `UsageResponse['series']` entry. Day periods are `'YYYY-MM-DD'`, hours `'YYYY-MM-DDTHH'` UTC. */
export interface SeriesPoint {
  period: string;
  source: string;
  tokens: number;
  costUsd: number;
}

export interface RangeQuery {
  from?: string;
  to?: string;
  resolution: "hour" | "day";
  /** Minutes east of UTC. */
  tzOffset: number;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const DAYS: Record<Exclude<RangeKey, "24h" | "all">, number> = { "7d": 7, "30d": 30, "90d": 90 };
/** All time switches to weekly points when its span is longer than this many days. */
const WEEKLY_AFTER_DAYS = 180;

export function rangeQuery(key: RangeKey, now: Date): RangeQuery {
  const tzOffset = -now.getTimezoneOffset();
  if (key === "all") return { resolution: "day", tzOffset };
  if (key === "24h") {
    const minute = Math.floor(now.getTime() / 60_000) * 60_000;
    return {
      from: new Date(minute - 24 * HOUR_MS).toISOString(),
      to: now.toISOString(),
      resolution: "hour",
      tzOffset,
    };
  }
  // Local calendar arithmetic: subtracting fixed milliseconds crosses DST days incorrectly.
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS[key] - 1));
  return { from: from.toISOString(), to: now.toISOString(), resolution: "day", tzOffset };
}

/** Folds day periods into ISO weeks, each named by its Monday, summed per source. */
export function foldWeekly(series: readonly SeriesPoint[]): SeriesPoint[] {
  const weeks = new Map<string, SeriesPoint>();
  for (const point of series) {
    const period = mondayOf(point.period.slice(0, 10));
    const key = JSON.stringify([period, point.source]);
    const week = weeks.get(key);
    if (week) {
      week.tokens += point.tokens;
      week.costUsd += point.costUsd;
    } else {
      weeks.set(key, { period, source: point.source, tokens: point.tokens, costUsd: point.costUsd });
    }
  }
  return [...weeks.values()].sort(
    (a, b) => compare(a.period, b.period) || compare(a.source, b.source),
  );
}

/** Whether the chart shows weekly points: all time spanning more than 180 days. */
export function isWeekly(series: readonly SeriesPoint[], key: RangeKey, now: Date): boolean {
  if (key !== "all") return false;
  const span = allTimeSpan(series, now);
  return span !== null && spansWeeks(span);
}

/**
 * Every period the chart and Day table show for the range, zero-filled: local days, UTC hours
 * for Past 24h, or Monday weeks for a long all-time span. Periods the series carries outside the
 * generated range (a legacy UTC day at the edge) are kept, so no value is dropped.
 */
export function fillPeriods(series: readonly SeriesPoint[], key: RangeKey, now: Date): string[] {
  let periods: string[];
  let normalize = (period: string) => period;
  if (key === "24h") {
    const from = Date.parse(rangeQuery(key, now).from!);
    periods = [];
    for (let hour = floorHour(from); hour <= floorHour(now.getTime()); hour += HOUR_MS) {
      periods.push(new Date(hour).toISOString().slice(0, 13));
    }
  } else if (key === "all") {
    const span = allTimeSpan(series, now);
    if (span === null) return [];
    if (spansWeeks(span)) {
      normalize = (period) => mondayOf(period.slice(0, 10));
      periods = enumerateDays(mondayOf(span.first), span.last, 7);
    } else {
      periods = enumerateDays(span.first, span.last);
    }
  } else {
    const today = localDay(now);
    periods = enumerateDays(addDays(today, -(DAYS[key] - 1)), today);
  }
  const all = new Set(periods);
  for (const point of series) all.add(normalize(point.period));
  return [...all].sort(compare);
}

/** First series day to the later of today and the last series day; null with no data. */
function allTimeSpan(series: readonly SeriesPoint[], now: Date): { first: string; last: string } | null {
  if (series.length === 0) return null;
  const days = series.map((point) => point.period.slice(0, 10)).sort(compare);
  const today = localDay(now);
  const last = days[days.length - 1]!;
  return { first: days[0]!, last: last > today ? last : today };
}

/** More than 180 days, counted inclusively from the two date keys. */
function spansWeeks(span: { first: string; last: string }): boolean {
  return (dayMs(span.last) - dayMs(span.first)) / DAY_MS + 1 > WEEKLY_AFTER_DAYS;
}

function floorHour(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function localDay(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Date-only arithmetic in UTC, so no zone or DST applies. */
function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function addDays(day: string, days: number): string {
  return new Date(dayMs(day) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday. */
function weekday(day: string): number {
  return new Date(dayMs(day)).getUTCDay();
}

function mondayOf(day: string): string {
  return addDays(day, -((weekday(day) + 6) % 7));
}

/** Every `step`-th day from `first` through `last`. */
function enumerateDays(first: string, last: string, step = 1): string[] {
  const days: string[] = [];
  const end = dayMs(last);
  if (Number.isNaN(dayMs(first)) || Number.isNaN(end)) return days;
  for (let cursor = dayMs(first); cursor <= end; cursor += step * DAY_MS) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
