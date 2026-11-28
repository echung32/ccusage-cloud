import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fillPeriods, foldWeekly, isWeekly, rangeQuery, type SeriesPoint } from '../usageRange';

const TZ = 'Pacific/Honolulu'; // UTC−10, no DST
beforeAll(() => vi.stubEnv('TZ', TZ));
afterEach(() => vi.stubEnv('TZ', TZ));
afterAll(() => vi.unstubAllEnvs());

// Saturday 2026-11-28, 3:07 PM in Honolulu (2026-11-29T01:07:42.500Z).
const NOW = new Date('2026-11-28T15:07:42.500-10:00');

function point(period: string, source: string, tokens: number, costUsd: number): SeriesPoint {
  return { period, source, tokens, costUsd };
}

describe('rangeQuery', () => {
  it('7d starts at local midnight six days before today, ending now', () => {
    const now = new Date('2026-11-28T15:00:00-10:00');
    expect(rangeQuery('7d', now)).toEqual({
      from: new Date('2026-11-22T00:00:00-10:00').toISOString(),
      to: now.toISOString(),
      resolution: 'day',
      tzOffset: -600,
    });
  });

  it('30d and 90d count calendar days back from today', () => {
    expect(rangeQuery('30d', NOW).from).toBe(new Date('2026-10-30T00:00:00-10:00').toISOString());
    expect(rangeQuery('90d', NOW).from).toBe(new Date('2026-08-31T00:00:00-10:00').toISOString());
  });

  it('uses calendar arithmetic across a DST change', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    // DST ends 2026-11-01; seven days back from Nov 3 starts in PDT.
    const q = rangeQuery('7d', new Date('2026-11-03T12:00:00-08:00'));
    expect(q.from).toBe(new Date('2026-10-28T00:00:00-07:00').toISOString());
    expect(q.tzOffset).toBe(-480);
  });

  it('24h starts 24 hours before now floored to the minute, by hour', () => {
    expect(rangeQuery('24h', NOW)).toEqual({
      from: '2026-11-28T01:07:00.000Z',
      to: NOW.toISOString(),
      resolution: 'hour',
      tzOffset: -600,
    });
  });

  it('all has no bounds', () => {
    const q = rangeQuery('all', NOW);
    expect(q).toEqual({ resolution: 'day', tzOffset: -600 });
    expect('from' in q).toBe(false);
    expect('to' in q).toBe(false);
  });
});

describe('foldWeekly', () => {
  it('sums days of the same ISO week into its Monday', () => {
    const folded = foldWeekly([
      point('2026-11-24', 'claude', 100, 1.5), // Tuesday
      point('2026-11-26', 'claude', 50, 0.25), // Thursday
    ]);
    expect(folded).toEqual([point('2026-11-23', 'claude', 150, 1.75)]);
  });

  it('keeps sources and weeks apart; Sunday belongs to the week before', () => {
    const folded = foldWeekly([
      point('2026-11-30', 'claude', 7, 0.07), // Monday
      point('2026-11-29', 'claude', 1, 0.01), // Sunday
      point('2026-11-23', 'codex', 2, 0.02), // Monday
      point('2026-11-25', 'claude', 3, 0.03),
    ]);
    expect(folded).toEqual([
      point('2026-11-23', 'claude', 4, 0.04),
      point('2026-11-23', 'codex', 2, 0.02),
      point('2026-11-30', 'claude', 7, 0.07),
    ]);
  });
});

describe('fillPeriods', () => {
  it('lists every local day of an N-day range', () => {
    expect(fillPeriods([], '7d', NOW)).toEqual([
      '2026-11-22',
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
    ]);
    expect(fillPeriods([], '30d', NOW)).toHaveLength(30);
    expect(fillPeriods([], '90d', NOW)).toHaveLength(90);
  });

  it('lists every UTC hour the 24h range touches, both ends inclusive', () => {
    const hours = fillPeriods([], '24h', NOW);
    expect(hours).toHaveLength(25);
    expect(hours[0]).toBe('2026-11-28T01');
    expect(hours[1]).toBe('2026-11-28T02');
    expect(hours[24]).toBe('2026-11-29T01');
  });

  it('keeps a series period that falls outside the generated range', () => {
    // A legacy excess day is a UTC day and may sit just past the local range.
    const periods = fillPeriods([point('2026-11-21', 'claude-code', 1, 0)], '7d', NOW);
    expect(periods[0]).toBe('2026-11-21');
    expect(periods).toHaveLength(8);
  });

  it('spans all time from the first period to today', () => {
    const series = [point('2026-11-25', 'claude', 1, 0), point('2026-11-20', 'codex', 1, 0)];
    expect(fillPeriods(series, 'all', NOW)).toEqual([
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
    ]);
  });

  it('is empty for all time with no data', () => {
    expect(fillPeriods([], 'all', NOW)).toEqual([]);
  });

  it('switches all time to Monday weeks when the span exceeds 180 days', () => {
    const series = [point('2025-11-01', 'claude', 1, 0)]; // a Saturday
    const weeks = fillPeriods(series, 'all', NOW);
    expect(weeks[0]).toBe('2025-10-27');
    expect(weeks[weeks.length - 1]).toBe('2026-11-23');
    expect(weeks).toHaveLength(57);
    expect(isWeekly(series, 'all', NOW)).toBe(true);
  });

  it('stays daily at exactly 180 days and goes weekly at 181', () => {
    const at180 = [point('2026-06-02', 'claude', 1, 0)];
    const at181 = [point('2026-06-01', 'claude', 1, 0)];
    expect(isWeekly(at180, 'all', NOW)).toBe(false);
    expect(fillPeriods(at180, 'all', NOW)).toHaveLength(180);
    expect(isWeekly(at181, 'all', NOW)).toBe(true);
    expect(isWeekly(at181, '90d', NOW)).toBe(false);
  });
});
