import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatDayShort, formatHourShort, formatPercent, formatTokens, formatUsd } from '../usageFormat';

beforeAll(() => vi.stubEnv('TZ', 'Pacific/Honolulu'));
afterAll(() => vi.unstubAllEnvs());

describe('formatTokens', () => {
  it('scales to K/M/B/T with 0–2 decimals', () => {
    expect(formatTokens(9_760_000_000)).toBe('9.76B');
    expect(formatTokens(76_500_000)).toBe('76.5M');
    expect(formatTokens(1_500)).toBe('1.50K'); // T3 keeps three significant figures
    expect(formatTokens(250_000)).toBe('250K');
    expect(formatTokens(3_000_000_000_000)).toBe('3T');
  });
  it('picks the unit after rounding, so 999,999 reads 1M', () => {
    expect(formatTokens(999_999)).toBe('1M');
  });
  it('prints small counts as integers', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(12.4)).toBe('12');
  });
});

describe('formatUsd', () => {
  it('formats dollars with grouping and two decimals', () => {
    expect(formatUsd(5369.33)).toBe('$5,369.33');
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.5)).toBe('$0.50');
  });
});

describe('formatPercent', () => {
  it('never rounds a nonzero share to 0% or a partial share to 100%', () => {
    expect(formatPercent(0.0004)).toBe('<0.1%');
    expect(formatPercent(0.9995)).toBe('>99.9%');
  });
  it('uses one decimal otherwise', () => {
    expect(formatPercent(0.801)).toBe('80.1%');
    expect(formatPercent(0)).toBe('0.0%');
    expect(formatPercent(1)).toBe('100.0%');
  });
});

describe('formatDayShort', () => {
  it('names the month and day', () => {
    expect(formatDayShort('2026-11-28')).toBe('Nov 28');
    expect(formatDayShort('2026-01-05')).toBe('Jan 5');
  });
});

describe('formatHourShort', () => {
  it('shows a UTC API hour in local 12-hour time', () => {
    // 01:00 UTC on Nov 29 is 3 PM on Nov 28 in Honolulu (UTC−10).
    expect(formatHourShort('2026-11-29T01')).toBe('3 PM');
    expect(formatHourShort('2026-11-28T10')).toBe('12 AM');
  });
  it('accepts a full ISO instant too', () => {
    expect(formatHourShort('2026-11-29T01:00:00.000Z')).toBe('3 PM');
  });
});
