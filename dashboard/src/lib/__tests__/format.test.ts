import { describe, expect, it } from 'vitest';
import { fmtTime } from '../format';

describe('format', () => {
  it('formats time and null', () => {
    expect(fmtTime('2026-06-24T09:02:00Z')).toBe('2026-06-24 09:02:00 UTC');
    expect(fmtTime(null)).toBe('—');
  });
});
